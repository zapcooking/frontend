/**
 * page.goto, tried again when the move is interrupted. WebKit can reload a page that is being
 * left, which cancels the move (#1132). It words that in two ways: "interrupted by another
 * navigation" and "Frame load interrupted". Any other error is thrown at once.
 */
export async function goTo(page, url) {
  for (let tries = 1; ; tries++) {
    try {
      return await page.goto(url);
    } catch (error) {
      if (
        tries === 5 ||
        !/interrupted by another navigation|frame load interrupted/i.test(error.message)
      )
        throw error;
      if (process.env.VERBOSE) console.log(`     interrupted, trying again: ${url}`);
      await page.waitForLoadState();
    }
  }
}
