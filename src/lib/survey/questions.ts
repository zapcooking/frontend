/**
 * The survey at /support/survey: every question and every line of wording
 * the page shows. The server validates answers against QUESTIONS too, so a
 * change here changes what /api/survey accepts.
 *
 * Changing the questions for a new round: give it a new SURVEY_ID. Answers
 * are stored per survey id, and the 20 places count per survey id.
 *
 * The questions below are placeholders until the final ones arrive.
 */

/** Stored with every answer. A new id starts a new survey with fresh places. */
export const SURVEY_ID = 'recipe-search-2027-01';

/** People who can take part. Declined answers don't count. */
export const SURVEY_PLACES = 20;

/** Longest answer to a text question, in characters. */
export const MAX_ANSWER_LENGTH = 1000;

export interface TextQuestion {
  id: string;
  type: 'text';
  label: string;
  /** May be left empty. Stored as an empty string. */
  optional?: boolean;
}

export interface ChoiceQuestion {
  id: string;
  type: 'choice';
  label: string;
  options: readonly { id: string; label: string }[];
}

export type SurveyQuestion = TextQuestion | ChoiceQuestion;

/** Every question must be answered unless marked optional. Ids are stored: don't rename one after the survey opens. */
export const QUESTIONS: readonly SurveyQuestion[] = [
  {
    id: 'last_search',
    type: 'text',
    label:
      'Think of the last time you looked for a recipe. What were you making, and where did you look first?'
  },
  {
    id: 'chosen',
    type: 'text',
    label: 'What did you end up using, and what made you choose it?'
  },
  {
    id: 'effort',
    type: 'text',
    label: 'What, if anything, took more effort than you expected?',
    optional: true
  },
  {
    id: 'last_used',
    type: 'choice',
    label: 'When did you last use Zap Cooking?',
    options: [
      { id: 'this_week', label: 'This week' },
      { id: 'this_month', label: 'This month' },
      { id: 'longer', label: 'Longer ago' },
      { id: 'never', label: 'Never' }
    ]
  }
];

export const COPY = {
  title: 'Tell us how you find recipes',
  intro:
    'A few short questions about the last time you looked for a recipe. It takes about five minutes.',
  callLabel: "I'm open to a 15-minute call about how I cook.",
  /** Shown before the Send button. */
  terms: [
    'The first 20 eligible people get a 1,000 sat zap, one per person, whatever they answer.',
    'Your account needs posts from before the survey opened, and must be able to receive zaps.',
    "We check each account and send zaps by hand, so it isn't instant.",
    'The Zap Cooking team sees your answers, stored with your public key. We may use AI tools to help sort them, without your public key or name. The zap itself is public.'
  ],
  send: 'Send',
  sending: 'Sending…',
  /** "[Sign in] to answer the survey." */
  signInLink: 'Sign in',
  signedOutAfterLink: 'to answer the survey.',
  /** "You're signed in … answers. [Sign in] with your private key …" */
  noSignerBeforeLink: "You're signed in with a public key only, which can't sign your answers.",
  noSignerAfterLink: 'with your private key, a signing extension, or a remote signer to answer.',
  loading: 'Checking whether the survey is open…',
  sent: "Thanks, we've got your answers. We check each account and send zaps by hand, so yours won't arrive right away.",
  alreadyAnswered:
    "You've already answered this survey with this account. Thanks! Your first answers are the ones we keep.",
  full: 'All 20 places have been taken. Thank you for wanting to help.',
  closed: "This survey isn't open right now.",
  failed: "Your answers didn't go through. Nothing you typed was lost. Please try again.",
  rateLimited: 'Too many tries from this connection. Please wait an hour and try again.',
  incomplete: 'Please answer every question that isn’t marked optional.',
  fieldMissing: 'Please answer this question.',
  optionalTag: '(optional)',
  tooLong: 'Each answer can be up to 1,000 characters.',
  privacyNote: 'How we handle survey answers is in our',
  privacyLink: 'Privacy Policy'
} as const;
