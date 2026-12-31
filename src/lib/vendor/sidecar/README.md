// Vendored from upstream composer core at d8bae890 (sync from upstream):
// sidecar-styles.css (verbatim, plus the row under a quoted or answered post: .show-toggle,
// .reply-target-foot, .mode-switch-btn, from Sidecar's reply/quote switch), composer-core.js (verbatim except NB_PLANS_URL points
// directly to https://nostr.build/plans/ instead of Sidecar's referral link, and quoted
// notes draw a card for their link: quotedLinkCard, renderQuotedText, fetchOgMeta;
// posts marked sensitive show a label instead: forCard; and a reply can be made a quote, or a
// quote a reply: switchablePost, for kinds 1 and 1111 only here, buildModeSwitch, and
// buildQuoteBlock's row, ctl.post and ctl.onReply).
//
// memeify.js: synced from upstream cc68e1b6 (before Sidecar's sepia Colorizer #837),
// tailored for Zap Cooking with a curated 11-font set and a photo Adjust tab
// (brightness, contrast, saturation, warmth, vignette, sharpness, plus B&W, Sepia, and Invert).
//
// meme-fonts.css: @font-face declarations for the 11 local Memeify typefaces in static/fonts/meme/.
// emoji-data.js: generated emoji table (self.SidecarEmoji), unchanged from cf29ba5f.
//
// sidecar-styles.css: the upload stripes on a thumbnail, .compose-thumb.is-uploading::after, are as
// of Sidecar 1.22.2.
