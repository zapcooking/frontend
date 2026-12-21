/**
 * Pure, zero-dependency recipe markdown validation, extraction, and formatting.
 *
 * Kept separate from `$lib/parser` so feeds, recipe grids, profile tabs, and
 * SSR route guards can validate/extract recipes without pulling `markdown-it`,
 * the 1,500+ entry `tlds` list, or `DOMPurify` into their bundles.
 */

export interface MarkdownInformation {

  prepTime: string;
  cookTime: string;
  servings: string;
}

export interface MarkdownTemplate {
  chefNotes?: string;
  information?: MarkdownInformation;
  ingredients: string[];
  directions: string[];
  additionalMarkdown?: string;
  /** What the app has no field for. See OtherSection. */
  otherSections?: OtherSection[];
}

/**
 * The name of a part, such as "For the sauce". It's a line of its own, `### For the sauce`,
 * above the first ingredient or step of that part.
 */
export const partName = (line: string): string | undefined =>
  line.trim().match(/^#{3,6}\s+(\S.*)$/)?.[1];

const SECTION_NAMES = [
  "Chef's notes",
  'Details',
  'Ingredients',
  'Directions',
  'Additional Resources'
] as const;
type SectionName = (typeof SECTION_NAMES)[number];

/**
 * A part of a recipe the edit forms have no field for, such as `## Notes` or a line
 * before the first heading. It's kept as written, to go back where it was.
 */
export interface OtherSection {
  /** The section it comes after, or '' at the start of the recipe. */
  after: SectionName | '';
  text: string;
  /** Lines inside that section, such as "Total time" in Details, not a part after it. */
  inside?: true;
}

/**
 * A recipe's text with its sections at `## `, the start of a line. A section ends only
 * at the next one, so any other `#` inside it is just text.
 *
 * Some recipes use smaller or indented headings (`### Directions`). Those count as
 * sections only when the recipe has no `## Ingredients` or no `## Directions`, and
 * only for a name that has no `## ` heading of its own.
 */
function withSectionHeadings(markdown: string): string {
  const text = markdown.replace(/^ {1,3}(?=## )/gm, '');
  const has = (name: string) => new RegExp(`^## ${name}`, 'im').test(text);
  if (has('Ingredients') && has('Directions')) return text;
  return SECTION_NAMES.filter((name) => !has(name)).reduce(
    (result, name) =>
      result.replace(new RegExp(`^[ \\t]*#{2,6} (?=${name}[A-Za-z ']*$)`, 'gim'), '## '),
    text
  );
}

interface RecipeSection {
  /** The text of the `## ` line, or empty for what comes before the first one. */
  heading: string;
  body: string;
  /** The section the app takes it for. Its heading may say more: "Ingredients for the sauce". */
  name?: SectionName;
  /** The heading is just that name. */
  plain: boolean;
  /** All of it, as written. */
  text: string;
}

function splitSections(markdown: string): RecipeSection[] {
  const sections = withSectionHeadings(markdown)
    .split(/^(?=## )/m)
    .map((part): RecipeSection => {
      if (!part.startsWith('## ')) return { heading: '', body: part, plain: false, text: part };
      const end = part.indexOf('\n');
      const heading = (end < 0 ? part : part.slice(0, end)).slice(3).trim();
      // Cheffy's prompt template spells one heading `## Chef's notes (optional)`, and
      // models sometimes copy it verbatim.
      const title = heading.replace(/^(Chef's notes)\s*\(optional\)$/i, '$1').toLowerCase();
      const name = /^[a-z\s']+$/.test(title)
        ? SECTION_NAMES.find((n) => title.startsWith(n.toLowerCase()))
        : undefined;
      return {
        heading,
        body: end < 0 ? '' : part.slice(end + 1),
        name,
        plain: title === name?.toLowerCase(),
        text: part
      };
    });

  // Cooks type `## ` headings of their own in the two free-text fields. Right after one
  // of those, a heading the app doesn't know is still part of it.
  return sections.filter(({ heading, body, name }, i) => {
    let before = i - 1;
    while (before >= 0 && sections[before].heading && !sections[before].name) before--;
    const field = sections[before];
    if (!heading || name || !field) return true;
    if (field.name !== "Chef's notes" && field.name !== 'Additional Resources') return true;
    field.body = `${field.body.trimEnd()}\n\n## ${heading}\n${body}`;
    return false;
  });
}

/**
 * Lenient parser for editing - extracts content without strict validation
 * Used when loading recipes for editing to avoid losing data due to format issues.
 *
 * `keepEveryLine` keeps everything the recipe page shows: smaller headings and very
 * short lines in the two lists, each as its own item, and every section with a known
 * name. Repeated ones are joined, with a longer heading kept as a smaller one. Use it
 * when the result is published again. Without it, only the first plain one is read.
 * It also returns the sections the app doesn't know, for createMarkdown to put back.
 */
export function parseMarkdownForEditing(
  markdown: string,
  { keepEveryLine = false } = {}
): MarkdownTemplate {
  const template: MarkdownTemplate = {
    ingredients: [],
    directions: []
  };

  template.information = {
    prepTime: '',
    cookTime: '',
    servings: ''
  };

  const sections = splitSections(markdown);
  const read = (name: SectionName): string | undefined => {
    let found = sections.filter((section) => section.name === name);
    if (!keepEveryLine) found = found.filter((section) => section.plain).slice(0, 1);
    if (found.length === 0) return undefined;
    return found
      .map(({ heading, body, plain }) => (plain ? body : `### ${heading}\n${body}`).trim())
      .filter(Boolean)
      .join('\n\n');
  };

  template.chefNotes = read("Chef's notes");

  // Extract Details
  const details = read('Details');
  const timesAndServings: (RegExpMatchArray | null)[] = [];
  if (details) {
    const prepMatch = details.match(/⏲️ Prep time[:\s]+([^\n]+)/i);
    const cookMatch = details.match(/🍳 Cook time[:\s]+([^\n]+)/i);
    const servingsMatch = details.match(/🍽️ Servings[:\s]+([^\n]+)/i);
    timesAndServings.push(prepMatch, cookMatch, servingsMatch);
    if (prepMatch) template.information.prepTime = prepMatch[1].trim();
    if (cookMatch) template.information.cookTime = cookMatch[1].trim();
    if (servingsMatch) template.information.servings = servingsMatch[1].trim();
  }

  // Extract Ingredients - be lenient with format
  const ingredients = read('Ingredients');
  if (ingredients) {
    const lines = ingredients.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('- ')) {
        template.ingredients.push(trimmed.substring(2).trim());
      } else if (trimmed.startsWith('* ')) {
        template.ingredients.push(trimmed.substring(2).trim());
      } else if (trimmed && (keepEveryLine || !trimmed.startsWith('#'))) {
        // Include non-empty lines that aren't headers
        template.ingredients.push(trimmed);
      }
    }
  }

  // Extract Directions - be lenient with format
  const directions = read('Directions');
  if (directions) {
    const lines = directions.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      // Match numbered steps (1. 2. etc)
      const numberedMatch = trimmed.match(/^(\d+)\.\s*(.+)$/);
      if (numberedMatch) {
        template.directions.push(numberedMatch[2].trim());
      } else if (trimmed.startsWith('- ')) {
        template.directions.push(trimmed.substring(2).trim());
      } else if (
        trimmed &&
        (keepEveryLine || (!trimmed.startsWith('#') && trimmed.length > 10))
      ) {
        // Include substantial non-empty lines
        template.directions.push(trimmed);
      }
    }
  }

  // Extract Additional Resources
  template.additionalMarkdown = read('Additional Resources');

  if (keepEveryLine) {
    const others: OtherSection[] = [];
    const detailLines = timesAndServings
      .reduce((rest, match) => (match ? rest.replace(match[0], () => '') : rest), details ?? '')
      .split('\n')
      .filter((line) => !/^\s*[-*]\s*$/.test(line))
      .join('\n')
      .trim();
    if (detailLines) others.push({ after: 'Details', text: detailLines, inside: true });
    let after: OtherSection['after'] = '';
    for (const { name, text } of sections) {
      if (name) after = name;
      else if (text.trim()) others.push({ after, text: text.trim() });
    }
    if (others.length > 0) template.otherSections = others;
  }

  return template;
}

export function validateMarkdownTemplate(markdown: string): MarkdownTemplate | string {
  const template: MarkdownTemplate = {
    ingredients: [],
    directions: []
  };

  template.information = {
    prepTime: '',
    cookTime: '',
    servings: ''
  };

  const sections = withSectionHeadings(markdown)
    .split(/^(?=## )/m)
    .filter((section) => /^## [A-Za-z\s']+\n/.test(section));

  if (sections.length === 0) {
    return 'Sections are missing.';
  }

  for (const section of sections) {
    if (section.startsWith("## Chef's notes")) {
      const chefNotes = section.slice("## Chef's notes".length).trim();
      if (chefNotes.length > 99999) {
        return "Chef's notes exceed character limit.";
      }
      template.chefNotes = chefNotes;
    } else if (section.startsWith('## Details')) {
      const detailsLines = section.split('\n').slice(1);
      for (const line of detailsLines) {
        const [key, value = ''] = line.split(': ');
        if (key === '- ⏲️ Prep time') {
          if (value.length > 999) {
            return 'Prep time exceeds character limit.';
          }
          template.information.prepTime = value;
        } else if (key === '- 🍳 Cook time') {
          if (value.length > 999) {
            return 'Cook time exceeds character limit.';
          }
          template.information.cookTime = value;
        } else if (key === '- 🍽️ Servings') {
          if (value.length > 999) {
            return 'Servings exceed character limit.';
          }
          template.information.servings = value;
        }
      }
    } else if (section.startsWith('## Ingredients')) {
      const ingredientsLines = section.split('\n').slice(1);
      for (const line of ingredientsLines) {
        if (line.startsWith('- ')) {
          const ingredient = line.substring(2).trim();
          if (ingredient.length > 9999) {
            return 'An ingredient exceeds the character limit.';
          }
          template.ingredients.push(ingredient);
        }
      }
    } else if (section.startsWith('## Directions')) {
      const directionsLines = section.split('\n').slice(1);
      let prevStepNumber = 0;
      // Loose text and wrong numbering mean this isn't a recipe, but only up to the
      // first `#`. Recipes have been published with anything after one, so refusing
      // them now would hide them. That text is kept instead.
      let strict = true;
      for (const line of directionsLines) {
        if (line.match(/^\d+\./)) {
          // @ts-expect-error i'm not going to mess with this, it's probably fine though.
          const stepNumber = parseInt(line.match(/^\d+/)[0], 10);
          if (strict && stepNumber !== prevStepNumber + 1) {
            return 'Directions are not in the correct ordered list format.';
          }
          const stepDescription = line.split(/^\d+\./)[1].trim();
          if (stepDescription.length > 9999) {
            return 'A step in the directions exceeds the character limit.';
          }
          template.directions.push(stepDescription);
          prevStepNumber = stepNumber;
        } else if (line.trim() !== '') {
          if (strict && !line.trim().startsWith('#')) {
            return 'Directions are not in the correct ordered list format.';
          }
          template.directions.push(line.trim());
        }
        if (line.includes('#')) strict = false;
      }
    } else if (section.startsWith('## Additional Resources')) {
      const additionalMarkdown = section.slice('## Additional Resources'.length).trim();
      template.additionalMarkdown = additionalMarkdown;
    }
  }

  if (template.directions.length < 1 || template.ingredients.length < 1) {
    return 'Directions and/or ingredients list too short.';
  }

  return template;
}

/** Whether this text is in our recipe format: ingredients, and numbered directions. */
export function isRecipeFormat(markdown: string | undefined): boolean {
  return !!markdown && typeof validateMarkdownTemplate(markdown) !== 'string';
}

export function createMarkdown(
  chefsnotes: string,
  preptime: string,
  cooktime: string,
  servings: string,
  ingredients: string,
  directions: string,
  additionalMarkdown: string,
  otherSections: OtherSection[] = []
) {
  const othersAfter = (name: OtherSection['after']) =>
    otherSections
      .filter(({ after, inside }) => after === name && !inside)
      .map(({ text }) => `\n${text}\n`)
      .join('');

  const detailLines = otherSections
    .filter(({ after, inside }) => after === 'Details' && inside)
    .map(({ text }) => `${text}\n`)
    .join('');

  // A smaller heading among the items goes back as a heading, not as an item.
  ingredients = ingredients.replace(/^- (?=#{3,6} )/gm, '');
  let step = 0;
  directions = directions.replace(/^\d+\. (#{3,6} )?/gm, (_, heading) =>
    heading ? heading : `${++step}. `
  );

  let template: string = othersAfter('');

  if (chefsnotes !== '') {
    template += `
## Chef's notes

${chefsnotes}
`;
  }
  template += othersAfter("Chef's notes");

  if (preptime !== '' || cooktime !== '' || servings !== '' || detailLines) {
    template += `
## Details

`;
    if (preptime !== '') {
      template += `- ⏲️ Prep time: ${preptime}
`;
    }

    if (cooktime !== '') {
      template += `- 🍳 Cook time: ${cooktime}
`;
    }

    // Where nearly every recipe has its total time.
    template += detailLines;

    if (servings !== '') {
      template += `- 🍽️ Servings: ${servings}
`;
    }
  }
  template += othersAfter('Details');

  if (ingredients.length > 1) {
    template += `
## Ingredients

`;
    template += ingredients;
  }
  template += othersAfter('Ingredients');

  if (directions.length > 1) {
    template += `

## Directions

`;
    template += directions;
  }
  template += othersAfter('Directions');

  if (additionalMarkdown !== '') {
    template += `

## Additional Resources

${additionalMarkdown}

`;
  }
  template += othersAfter('Additional Resources');

  return template;
}

// A phase is a part the cook named. We never guess them from the steps' words: that put
// steps in the wrong one (such as "Bake for 65 minutes" under Finishing).
export interface DirectionPhase {
  id: string;
  title: string;
  /** Only when the cook gave it one: steps before the first name have none. */
  name?: string;
  steps: Array<{ number: number; text: string }>;
}

interface DirectionLine {
  text: string;
  /** Without one it follows the step before. */
  number?: number;
}

/** A name with no steps of its own stays a step: some cooks write every step as a heading. */
function inPhases(lines: DirectionLine[]): DirectionPhase[] {
  const phases: DirectionPhase[] = [];
  const names = lines.map(({ text }) => partName(text));
  // Some cooks start again at 1 in each part. Two steps can't share a number here.
  const hasNames = names.some(Boolean);
  let last = 0;
  lines.forEach(({ text, number }, i) => {
    const name = names[i];
    if (name && i + 1 < lines.length && !names[i + 1]) {
      phases.push({ id: `directions-${phases.length}`, title: name, name, steps: [] });
      return;
    }
    if (!phases.length) phases.push({ id: 'directions', title: 'Directions', steps: [] });
    last = hasNames ? last + 1 : (number ?? last + 1);
    phases[phases.length - 1].steps.push({ number: last, text: name ?? text });
  });
  return phases;
}

/**
 * Flexible parser for directions that handles various formats
 */
function extractDirectionsFlexible(markdown: string): DirectionLine[] {
  // Try strict validation first (numbered format)
  const validated = validateMarkdownTemplate(markdown);
  if (typeof validated !== 'string' && validated.directions && validated.directions.length > 0) {
    return validated.directions.map((text) => ({ text }));
  }

  // Fallback: Try to extract from ## Directions section with flexible parsing
  const directionsMatch = markdown.match(/## Directions\s*\n([\s\S]*?)(?=\n## |$)/i);
  if (directionsMatch) {
    const directionsContent = directionsMatch[1].trim();
    const steps: DirectionLine[] = [];
    
    // Split by lines and process each
    const lines = directionsContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    let stepNumber = 1;
    for (const line of lines) {
      // Check if line starts with a number (numbered format)
      const numberedMatch = line.match(/^(\d+)\.\s*(.+)$/);
      if (numberedMatch) {
        steps.push({
          number: parseInt(numberedMatch[1], 10),
          text: numberedMatch[2].trim()
        });
        stepNumber = parseInt(numberedMatch[1], 10) + 1;
      } else if (line.match(/^[-*•]\s+/)) {
        // Bullet point format - treat as step
        steps.push({
          number: stepNumber++,
          text: line.replace(/^[-*•]\s+/, '').trim()
        });
      } else if (partName(line)) {
        steps.push({ text: line });
      } else if (line.length > 10) {
        // Plain text line (not a header or empty) - treat as step
        // Skip very short lines that might be formatting
        steps.push({
          number: stepNumber++,
          text: line
        });
      }
    }
    
    if (steps.length > 0) {
      return steps;
    }
  }

  // Last resort: Look for "Directions" heading (case-insensitive, without ##)
  const altDirectionsMatch = markdown.match(/(?:^|\n)Directions\s*\n([\s\S]*?)(?=\n(?:## |[A-Z][a-z]+:)|$)/i);
  if (altDirectionsMatch) {
    const directionsContent = altDirectionsMatch[1].trim();
    const steps: DirectionLine[] = [];
    
    // Split by periods followed by space or newline, or by newlines. The
    // marker dance replaces lookbehind (a parse-time SyntaxError on iOS
    // Safari < 16.4): sentence boundaries become \u0000, newlines keep
    // their \n attached to the preceding piece exactly like (?<=\n) did.
    const sentences = directionsContent
      .replace(/([.!?])\s+(?=[A-Z])/g, '$1\u0000')
      .replace(/\n/g, '\n\u0000')
      .split('\u0000')
      .map(s => s.trim())
      .filter(s => s.length > 10); // Filter out very short fragments
    
    sentences.forEach((sentence, index) => {
      steps.push({
        number: index + 1,
        text: sentence.replace(/^[-*•\d+\.]\s*/, '').trim() // Remove any leading bullets or numbers
      });
    });
    
    if (steps.length > 0) {
      return steps;
    }
  }

  return [];
}

/**
 * Extracts directions from markdown, in a phase for each part the cook named. Steps are
 * numbered through all of them.
 */
export function extractAndGroupDirections(markdown: string): {
  directions: DirectionPhase[];
  markdownWithoutDirections: string;
} {
  const directions = inPhases(extractDirectionsFlexible(markdown));

  // Remove Directions section from markdown (case-insensitive, handles various formats)
  let markdownWithoutDirections = markdown;
  const directionsSectionRegex = /## Directions\s*\n[\s\S]*?(?=\n## |$)/i;
  if (directionsSectionRegex.test(markdownWithoutDirections)) {
    markdownWithoutDirections = markdownWithoutDirections.replace(directionsSectionRegex, '').trim();
  } else {
    const altDirectionsRegex = /(?:^|\n)Directions\s*\n[\s\S]*?(?=\n(?:## |[A-Z][a-z]+:)|$)/i;
    if (altDirectionsRegex.test(markdownWithoutDirections)) {
      markdownWithoutDirections = markdownWithoutDirections.replace(altDirectionsRegex, '').trim();
    }
  }

  return { directions, markdownWithoutDirections };
}

/**
 * Extracts recipe details (prep time, cook time, servings) from markdown
 * Returns null values if not found
 */
export interface RecipeDetails {
  prepTime: string | null;
  cookTime: string | null;
  servings: string | null;
}

export function extractRecipeDetails(markdown: string): RecipeDetails {
  const details: RecipeDetails = {
    prepTime: null,
    cookTime: null,
    servings: null
  };

  // Try using validateMarkdownTemplate first (handles strict format)
  const validated = validateMarkdownTemplate(markdown);
  if (typeof validated !== 'string' && validated.information) {
    details.prepTime = validated.information.prepTime || null;
    details.cookTime = validated.information.cookTime || null;
    details.servings = validated.information.servings || null;
    
    // If we got any details, return early
    if (details.prepTime || details.cookTime || details.servings) {
      return details;
    }
  }

  // Fallback: Try flexible extraction from Details section
  const detailsMatch = markdown.match(/## Details\s*\n([\s\S]*?)(?=\n## |$)/i);
  if (detailsMatch) {
    const detailsContent = detailsMatch[1].trim();
    const lines = detailsContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
    
    for (const line of lines) {
      // Match patterns like "- ⏲️ Prep time: ..." or "- Prep time: ..."
      const prepMatch = line.match(/[-•]\s*(?:⏲️|⏱️)?\s*Prep\s+time:?\s*(.+)/i);
      if (prepMatch) {
        details.prepTime = prepMatch[1].trim();
        continue;
      }
      
      // Match patterns like "- 🍳 Cook time: ..." or "- Cook time: ..."
      const cookMatch = line.match(/[-•]\s*(?:🍳|🔥|⏰)?\s*Cook\s+time:?\s*(.+)/i);
      if (cookMatch) {
        details.cookTime = cookMatch[1].trim();
        continue;
      }
      
      // Match patterns like "- 🍽️ Servings: ..." or "- Servings: ..."
      const servingsMatch = line.match(/[-•]\s*(?:🍽️|👥|🥘)?\s*Servings:?\s*(.+)/i);
      if (servingsMatch) {
        details.servings = servingsMatch[1].trim();
        continue;
      }
    }
  }

  return details;
}
