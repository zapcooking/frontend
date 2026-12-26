/** What the "Choose your zap.cooking name" window and the page after checkout say when something goes wrong. */
export const NAME_TAKEN = 'That name is taken. Try another.';
export const NAME_NOT_CHECKED = 'We couldn’t check that name. Try again.';
export const NAME_NOT_SAVED = 'We couldn’t save your name. Try again.';
export const NAME_NOT_ON_PROFILE =
  'Your name is saved, but we couldn’t add it to your profile. You can add it yourself: edit your profile and put it in the NIP-05 field.';

/** Our server says the same when there's no membership and when it couldn't check. */
export const NAME_NO_MEMBERSHIP =
  'Your name wasn’t saved, because we couldn’t confirm your membership. Try again. If this keeps happening, email support@zap.cooking.';

/** What our name checks and server answer, and what the window says for it. */
const SAID: Record<string, string> = {
  'Username is required': 'Enter a name.',
  'Username must be at least 3 characters': 'Your name must be at least 3 characters.',
  'Username must be 20 characters or less': 'Your name must be 20 characters or less.',
  'Username can only contain letters, numbers, and underscores':
    'Your name can only contain letters, numbers, and underscores.',
  'This username is reserved': 'That name is reserved. Try another.',
  'Username is not available': NAME_TAKEN,
  'Your signer is needed to claim a username. Check your signer and try again.':
    'Choosing a name needs your approval. Check the app or extension you sign in with, then try again.',
  'Could not verify your signature. Please try again.':
    'We couldn’t confirm it was you. Try again.',
  'Active membership required to claim NIP-05': NAME_NO_MEMBERSHIP,
  'Active membership required': NAME_NO_MEMBERSHIP,
  'Error checking membership status': NAME_NO_MEMBERSHIP,
  'Membership has expired. Please renew to claim NIP-05':
    'Your membership has expired. Renew it to choose a name.'
};

/** Anything else, such as a server's own error text, isn't shown as it is. */
export const nameProblem = (error: string | undefined): string =>
  (error && Object.hasOwn(SAID, error) && SAID[error]) || NAME_NOT_SAVED;
