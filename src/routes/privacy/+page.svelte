<script lang="ts">
  // Cloudflare Scrape Shield rewrites every email address in the served HTML to
  // "[email protected]" at the edge — after the Worker responds — and restores it
  // only by running /cdn-cgi/scripts/.../email-decode.min.js. Legal pages must
  // remain readable with no JS. <!--email_off--> is Cloudflare's opt-out.
  //
  // It has to be injected as raw HTML: Svelte strips comments from components
  // (compilerOptions.preserveComments defaults to false), so markers written
  // literally in the template never reach the edge and the opt-out silently
  // does nothing. The markers wrap the whole anchor, not just the visible text,
  // because Cloudflare rewrites the mailto: href as well as the link body.
  const SUPPORT_EMAIL =
    '<!--email_off--><a href="mailto:support@zap.cooking" class="text-primary hover:underline">support@zap.cooking</a><!--/email_off-->';
</script>

<svelte:head>
  <title>Privacy Policy | Zap Cooking</title>
  <meta
    name="description"
    content="Zap Cooking Privacy Policy — Learn how we handle your information on our decentralized recipe and food community platform."
  />
</svelte:head>

<article class="max-w-2xl mx-auto">
  <h1 class="text-3xl font-bold mb-8" style="color: var(--color-text-primary)">Privacy Policy</h1>

  <div class="flex flex-col gap-6 leading-relaxed" style="color: var(--color-text-primary)">
    <p class="text-sm opacity-75">Last updated: January 1, 2027</p>

    <p>Zap Cooking LLC ("Zap Cooking," "we," "our," or "us") respects your privacy and is committed to transparency about how information is handled when you use our website, mobile applications, and related services (collectively, the "Service").</p>

    <p>Zap Cooking is built on decentralized technology and is designed to minimize the collection and retention of personal data. This Privacy Policy explains what information we collect, how we use it, and your choices.</p>

    <!-- Section 1 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">1. Information We Collect</h2>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.1 Information You Provide or Publish</h3>

    <p>Zap Cooking does not require or collect email addresses, real names, phone numbers, or traditional account credentials for general use of the Service.</p>

    <p>Users interact with the Service using decentralized identifiers and cryptographic key pairs provided by the Nostr protocol. Any content you choose to publish — including recipes, comments, images, profile information, marketplace listings, and product descriptions — is user-generated and controlled by you.</p>

    <p>Most content you create is published directly to Nostr relays and is not stored on Zap Cooking servers. There are two exceptions. When you use an AI feature, the content you submit passes through our servers and is forwarded to our AI provider. And we hold a small set of records against your public key — described in "What we hold against your public key" below.</p>

    <p>If you contact us directly (for example, via email to {@html SUPPORT_EMAIL}), we may receive and retain your email address, name, and the content of your communication for the purpose of responding to your inquiry.</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.2 Payment Information</h3>

    <p>If you purchase a membership, boost, sponsorship, promoted listing, or other paid feature, your payment is processed by a third-party payment provider. Currently, we use:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li><strong>Stripe</strong> for credit card and subscription billing</li>
      <li><strong>Lightning payment services</strong> for Bitcoin/Lightning transactions</li>
    </ul>

    <p>Zap Cooking does not directly collect or store your full credit card number, bank account number, or wallet private keys. Stripe may collect billing information, including your name, email address, card details, and billing address, in accordance with Stripe's own privacy policy. Lightning payments are processed through third-party wallets and payment infrastructure that Zap Cooking does not control.</p>

    <p>We may receive limited transaction-related information from payment providers, such as confirmation of payment, transaction identifiers, payment method type, billing country, and subscription status, as necessary to confirm payment, fulfill features, maintain records, prevent fraud, and operate the Service.</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.3 Marketplace Activity</h3>

    <p>If you use The Market to create listings or communicate with other users about potential transactions, the following applies:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li><strong>Listings</strong> are published via the Nostr protocol and are publicly accessible on decentralized relays. Listing content (product descriptions, images, pricing) is user-generated and is not stored on centralized servers operated by Zap Cooking. Market listings may include an optional location indicating where an item ships from. If you provide one, it is published publicly with the listing.</li>
      <li><strong>Messaging</strong> between buyers and sellers uses Nostr direct messages routed through Nostr relays. Direct messages are end-to-end encrypted. We cannot read them, and neither can the relays that carry them. Media you attach to a direct message is encrypted before it is uploaded, so the media server stores content it cannot read. Group chat messages are not encrypted and are visible to the operator of the relay hosting the group.</li>
      <li><strong>Payments between users</strong> are conducted directly between parties using third-party wallets and payment tools. Zap Cooking does not process, hold, or have visibility into user-to-user payments.</li>
    </ul>

    <p>If you are required to provide documentation to Zap Cooking in connection with marketplace participation (such as identification, permits, or compliance documentation as described in our Terms of Service), we will retain that documentation only for as long as reasonably necessary for the purpose for which it was collected.</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.4 Technical and Analytics Information</h3>

    <p>Zap Cooking uses Cloudflare for hosting, content delivery, and analytics.</p>

    <p>Cloudflare may process limited technical information in connection with delivering the Service, including IP addresses, browser type, device type, pages visited, referring URLs, and approximate geographic location. This information is used in aggregate for performance monitoring, security, and analytics purposes.</p>

    <p>Zap Cooking does not use tracking cookies, advertising cookies, or third-party advertising networks. We do not build user profiles for targeted advertising.</p>

    <p>Cloudflare may set limited technical cookies necessary for security and performance (such as bot detection and DDoS protection). For more information, see Cloudflare's privacy policy.</p>

    <p>Cloudflare's website analytics — including pages visited, referring URLs, and browser type — apply to browsing on zap.cooking and not to the mobile applications.</p>

    <p>Requests the mobile applications make to our servers also pass through Cloudflare, which processes IP addresses and request metadata in order to route traffic and protect against abuse. We do not use this information to determine or store your location, and the mobile applications do not request location access from your device.</p>

    <p>To show who is a member, our website asks our servers about the people whose pictures, profiles or listings appear on the page, and our mobile apps ask about the person whose profile you open. Some website pages also ask about people you may not see. For example, The Market asks about sellers to decide whose listings to show. Our website and mobile apps may also ask about your own account, and some of those requests are signed with your key, which tells us they come from you. Requests about other people include their public keys but don't say who is asking. Like other requests to our servers, they pass through Cloudflare with your IP address, and they may appear in our hosting logs for a limited period. We don't use them to track which people or profiles you view.</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.5 On-Device Storage</h3>

    <p>The Service stores information on your device — application preferences in the mobile apps, and browser local storage on the website — to keep settings such as your theme, session state, and wallet connection details. This information stays on your device and is not sent to us, except cooking preferences used with Cheffy, as described in "AI features".</p>

    <p>Some settings are not only local. Your relay list and your mute and block lists are published to Nostr as events signed with your own key, which means they are stored on relays, including ours. Your private key stays on your device unless an encrypted copy is saved in one of these places: on our servers, if you use passkey sign-in with “Sign in on other devices” turned on (section 8); in your own Google Drive, if you made a Google Drive backup (section 7); or in your iCloud Keychain, if you created your account with Continue with Apple (section 7).</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.6 What we hold against your public key</h3>

    <p>We maintain a small set of records keyed to your Nostr public key:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li>Your membership status and tier, including Cook+</li>
      <li>Your AI credit balance and usage counts</li>
      <li>A reference to any payment you have made, so we can activate your membership</li>
      <li>If you host live streams: a record of each stream, a record that you confirmed you are 18 or older and agreed to the Terms of Service, and whether you have been blocked from hosting (see "Live video" below)</li>
      <li>If you have asked for access to host live streams: your request and our decision</li>
      <li>If you have answered a survey: your answers (see "Surveys" below)</li>
    </ul>

    <p>These contain no name, email address, phone number, card number, or billing address, because we do not collect those. You can request deletion of them at any time — see our <a href="/delete-account" class="text-primary hover:underline">Account and Data Deletion</a> page. A few live-streaming records are kept after an account is deleted: records under review because of a report, records we must preserve by law, and a block from hosting. "Live video" below explains when.</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.7 Reports you send us</h3>

    <p>If you report a live stream, a comment, an article, or other content, or flag a Nourish score, we keep what you send (the link, the reason, anything you write, and whether you used our website, Android app or iPhone app) for 90 days. Reports about a live stream can be kept longer while a review is open or when the law requires it (see "Live video" below).</p>

    <p>To limit abuse of reporting, we store a pseudonymous identifier derived from your IP address, not the address itself. It is made with a value that changes every day, and for live stream reports it is also computed with a secret key held only on our servers. This makes the identifier hard to link back to an IP address, but we still treat it as personal data. We use it only to recognize repeated or abusive reports, and it is deleted with the report.</p>

    <p>Reports about child safety or illegal content outside live streams are different. We keep the ID of the post, if you reported one, the account you reported, the reason, anything you write, whether you used our website, Android app or iPhone app, and the time, and we may keep them longer than 90 days. The report itself has no identifier for who sent it. To limit abuse, we count reports separately, using a pseudonymous identifier derived from your IP address, and delete that count within about a day.</p>

    <p>You do not need an account to report a live stream. Reporting a comment in a stream's chat requires you to be signed in: your browser signs the request, and we check the signature but do not store your public key with the report or include it in the alert. For each live stream report, our moderators receive an encrypted Nostr direct message with the reason and a link to the stream, and nothing about you. Child safety and violence reports alert them every time; other reports about the same stream are grouped, with at most one alert per stream every 10 minutes. A report does not end a stream on its own: a moderator reviews it and decides what to do, and can act right away, before a review is complete.</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">1.8 Surveys</h3>

    <p>Sometimes we ask people to answer a short survey on Zap Cooking. Taking part is up to you.</p>

    <p><strong>What we collect.</strong> Your answers, whether you said you're open to a call, and when you sent them. You have to be signed in to answer, and we store your answers with your public key.</p>

    <p><strong>Why.</strong> To learn how people cook and look for recipes, so we can make Zap Cooking better; to check that an account can take part; and to send a zap to the people who do. If you said you're open to a call, we may send you a private message on Nostr to arrange one.</p>

    <p><strong>Who sees them.</strong> The Zap Cooking team. We may use AI tools to help us sort the answers, and we leave out your public key and name when we do. We don't publish your answers or send them to Nostr relays. If we'd like to quote you, we'll ask you first. The zap we send you is public on Nostr, like any zap.</p>

    <p><strong>How long we keep them.</strong> We delete survey answers within 90 days after the survey closes, and sooner if you delete your account.</p>

    <!-- Section 2 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">2. How We Use Information</h2>

    <p>Information is used only to:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li>Provide, operate, and maintain the Service</li>
      <li>Process payments and fulfill paid features, memberships, sponsorships, and promoted listings</li>
      <li>Enable community interaction, content sharing, and marketplace features</li>
      <li>Maintain performance, reliability, security, and fraud prevention</li>
      <li>Respond to user inquiries and support requests</li>
      <li>Enforce our Terms of Service and other policies</li>
      <li>Comply with applicable legal obligations</li>
      <li>Improve the Service based on aggregated, non-identifying usage data</li>
    </ul>

    <p>Zap Cooking does not sell personal data. We do not use personal data for targeted advertising, behavioral profiling, or user tracking across third-party websites or services.</p>

    <!-- Section 3 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">3. Decentralized Data and Public Content</h2>

    <p>Zap Cooking leverages the Nostr protocol, which means:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li>Content you choose to publish — including recipes, comments, profile information, and marketplace listings — may be publicly accessible on decentralized relays operated by Zap Cooking and by independent third parties.</li>
      <li>Once published to decentralized infrastructure, content may be copied, cached, indexed, archived, or retained by third-party relays, clients, search engines, and other systems beyond Zap Cooking's control. Complete deletion may not be possible.</li>
      <li>Marketplace listings are inherently public and commercial in nature. Product descriptions, images, and pricing published via the Nostr protocol may be indexed or cached by third-party services.</li>
      <li>Zap Cooking does not control third-party relays or their data retention, moderation, or privacy practices.</li>
    </ul>

    <p>You are responsible for managing your cryptographic keys and for the content you choose to make public.</p>

    <!-- Section 4 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">4. Community-Managed Relays</h2>

    <p>Zap Cooking operates certain community-managed relays, including:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li><strong>The Pantry</strong> (pantry.zap.cooking) — a NIP-29 group relay for public group chats</li>
    </ul>

    <p>Content published to these relays is transmitted by users and stored on relay infrastructure operated or supported by Zap Cooking. This content is generally public (or group-public in the case of NIP-29 groups) and is subject to community moderation.</p>

    <p>Zap Cooking may access, review, moderate, preserve, or remove content on relays we operate where necessary to enforce our Terms of Service, respond to reports, address safety or legal concerns, or comply with applicable law.</p>

    <p>For relays we do not operate, we have no ability to access, moderate, or remove content.</p>

    <!-- Section 5 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">5. Sharing of Information</h2>

    <p>Zap Cooking does not sell, rent, or trade personal information to third parties.</p>

    <p>Third-party services that receive information in connection with the Service:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li><strong>Nostr relays.</strong> Content you publish — recipes, posts, comments, reactions, profile information, group messages, and Market listings — is transmitted to Nostr relays. Some are operated by us; most are not. The application connects by default to independently operated relays including <code>nos.lol</code>, <code>purplepag.es</code>, <code>relay.primal.net</code>, and <code>nostr.wine</code>. Recipes and longform posts are also mirrored to <code>pantry.zap.cooking</code>, which we operate, as is anything you publish from the members tab. You can change your general relay list in the application's relay settings, but that list is not the whole picture. Some relays are built into the application and stay in use whichever list you set — currently including <code>purplepag.es</code>, <code>nos.lol</code>, and <code>nostr.wine</code> — to look up where other people publish and to fetch their profile information. The application then connects to the relays those people have chosen, and to any relay named in a profile link inside content you open. Which relays those are depends on whose recipes and posts you view, not on your settings. <strong>Publishing to third-party relays is the normal operation of the service, not an exception</strong>, and content sent to a relay we do not operate is outside our control.</li>
      <li><strong>Feature-specific relays.</strong> Some features connect to additional relays that are not part of your relay list and are not user-configurable. Longform articles are published to and discovered through <code>eden.nostr.land</code>, <code>relay.noswhere.com</code>, and <code>antiprimal.net</code>. Encrypted drafts are stored on <code>eden.nostr.land</code> unless your account publishes its own draft relay list. Zap totals and top-zapper lists are read from <code>offchain.pub</code> and <code>relay.snort.social</code>. Market listings are published to <code>relay.nostr.net</code>. If you use the follow-list recovery tool, it searches archival relays including <code>nostr.mom</code> and <code>relay.noswhere.com</code>, and republishes your restored follow list to them.</li>
      <li><strong>What relays learn when you read.</strong> Reading and searching send requests to relays, not only publishing. Opening a recipe asks a set of relays built into the app — currently including <code>nos.lol</code>, <code>relay.primal.net</code>, <code>nostr.wine</code>, <code>offchain.pub</code>, and <code>relay.snort.social</code> — for that recipe's zaps, whether or not you are signed in. <strong>Searching sends the text you type to a third party</strong>: searching — recipes, posts, and people — goes to Brainstorm's search relay at <code>search.brainstorm.world</code>, which ranks results through a web-of-trust viewpoint: queries carry that relay's own observer key, so nothing about the person typing — not even a public key — is attached to a search. People search also reads Primal's cache service at <code>cache1.primal.net</code> and <code>cache2.primal.net</code>, which also serves the main feed, longform reads, and profile pages. If our own counting service is unavailable, your browser asks relays directly for likes and comment counts. The built-in relays used to look up where other people publish also receive the accounts whose posts you are viewing, whether or not you are signed in. None of these are changed by your relay settings. Mention autocomplete works differently — it searches whichever relays you have configured. Requests for zaps, counts, and cached feed data are not signed and do not include your public key. Some relays require sign-in before they will answer; where that happens and you are signed in, the app authenticates with your public key. Our servers also query relays on your behalf, for example to build engagement counts; in those cases the relay sees our server rather than you.</li>
      <li><strong>Blossom media servers.</strong> Images and video you upload are stored on Blossom servers, which are operated independently of Zap Cooking. The default is <code>blossom.primal.net</code>; you can change it in settings. We do not host your media.</li>
      <li><strong>OpenAI.</strong> Content you submit to our AI features is sent to OpenAI for processing. See "AI features" below.</li>
      <li><strong>nostr.build GIFs.</strong> When you search for a GIF in the composer, your typed search term is sent to our server, which forwards it to <code>gifs.nostr.build</code> (our server holds only the API key). GIF previews and picked GIFs load from <code>image.nostr.build</code>. Nothing is sent until you open the GIF picker.</li>
      <li><strong>Google.</strong> Optional, only if you create or restore an encrypted key backup in Google Drive. See "Google Drive and iCloud key backups" below.</li>
      <li><strong>Apple.</strong> Optional, only if you use Continue with Apple in the iPhone app. See "Google Drive and iCloud key backups" below.</li>
      <li><strong>Stripe.</strong> Card payment processing.</li>
      <li><strong>Cloudflare.</strong> Hosting, content delivery, security, and website analytics for zap.cooking, and live video delivery for Go live streams (Cloudflare Stream).</li>
    </ul>

    <p>We may also share limited information in the following circumstances:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li><strong>Legal compliance.</strong> We may disclose information if required by law, regulation, legal process, or governmental request, or if we believe in good faith that disclosure is necessary to protect the rights, safety, or property of Zap Cooking, our users, or the public.</li>
      <li><strong>Safety and enforcement.</strong> We may share information with law enforcement, regulators, or other third parties where we believe it is necessary to address fraud, abuse, safety concerns, child safety concerns, or violations of our Terms of Service.</li>
      <li><strong>Business transfers.</strong> If Zap Cooking is involved in a merger, acquisition, financing, reorganization, or sale of assets, information may be transferred as part of that transaction. We will provide notice if your information becomes subject to a different privacy policy.</li>
    </ul>

    <!-- Section 6 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">6. AI features</h2>

    <p>Zap Cooking offers AI-assisted features including Cheffy, Sous Chef recipe extraction, note review, and Nourish scoring. They are optional. If you do not use them, none of your content is sent to OpenAI.</p>

    <p><strong>What is sent.</strong> When you use one of these features, the content you submit — recipe text, a URL, an image, or your message to Cheffy — is transmitted to our servers and forwarded to OpenAI for processing. If you use Ask Cheffy on a recipe, each message also sends that recipe's text, your servings and the step you're on, until you remove the recipe. If you turn on "Use my cooking preferences", the saved preferences that apply to your Cheffy chat request are sent too. Plan with Cheffy has its own form, which fills in your saved servings and, for plans with only weeknight dinners, your saved time limit. Those are sent with your plan even if "Use my cooking preferences" is off, but you can change or clear them first. When "Use My Pantry" is on for a plan, the names of your pantry ingredients are sent too. Your dietary goal is sent only if you choose to share it. Your Nostr public key is associated with the request so we can apply your membership entitlement and credit balance.</p>

    <p><strong>Nourish results are published publicly.</strong> When a recipe is scored, the resulting scores, suggested improvements, and ingredient signals are published to Nostr relays, including relays we do not operate. This is how Nourish scores appear across the network. Like anything published to Nostr, these results are public and permanent, and we cannot retract them from relays we do not control.</p>

    <p><strong>Cheffy conversations are not stored on our servers.</strong> Your conversation history is held on your device and sent with each request. We do not keep a copy.</p>

    <p><strong>What we retain.</strong> Your AI credit balance and usage counts, keyed to your public key.</p>

    <p><strong>Error logs.</strong> When an AI request fails to process correctly, our systems log the response so we can diagnose the failure. These logs can contain the content of that response. They are held in our infrastructure logging for a limited period and then deleted automatically.</p>

    <p><strong>OpenAI's handling.</strong> OpenAI processes this content under its API terms. As of the date of this policy, OpenAI states that data submitted through its API is not used to train its models, and that API inputs and outputs are deleted after 30 days unless it is legally required to retain them.</p>

    <!-- Section 7 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">7. Google Drive and iCloud key backups</h2>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">7.1 Google Drive (Android app and website)</h3>

    <p>The Zap Cooking Android app can save an encrypted backup of your Nostr private key to your own Google Drive. This is optional. You can restore that backup in the Android app or on our website. The website no longer creates new backups.</p>

    <p>To create or restore a backup, you sign in with Google and allow access to Zap Cooking's own folder in your Drive. We use the account ID Google assigns you, together with the PIN you choose, to encrypt and decrypt your backup. This happens on your device.</p>

    <p>Google's sign-in response can also include your email address, name, and profile picture. <strong>We do not use or save them, and we do not send them or your Google account ID to our servers.</strong></p>

    <p>Your backup is stored in an application-specific folder in <strong>your own Google Drive</strong>. It is encrypted before it leaves your device. We cannot read it, and we cannot see any other content in your Drive. The file belongs to you, and deleting it is done through Google Drive. See our <a href="/delete-account" class="text-primary hover:underline">Account and Data Deletion</a> page.</p>

    <p>If you do not create or restore a Google Drive backup, this Google sign-in does not happen.</p>

    <h3 class="text-xl font-semibold mt-6 mb-3" style="color: var(--color-text-primary)">7.2 iCloud (iPhone app)</h3>

    <p>If you create an account with Continue with Apple in the Zap Cooking iPhone app, the app saves an encrypted backup of your Nostr private key to your iCloud Keychain. This is optional: you can create an account without Apple.</p>

    <p>To create or restore a backup, you sign in with Apple. We use the account ID Apple assigns you, together with the PIN you choose, to encrypt and decrypt your backup. This happens on your device. We do not send your Apple account ID to our servers.</p>

    <p><strong>Name.</strong> The first time you sign in, Apple may share your name. The app uses it to fill in your display name at sign-up. You can change it or remove it. If you keep it, it becomes part of your public Nostr profile.</p>

    <p><strong>Email.</strong> Apple may also share an email address. <strong>We do not use it, save it, or send it to our servers.</strong></p>

    <p>Your backup is encrypted before it is saved to <strong>your own iCloud Keychain</strong>, and we cannot read it. If iCloud Keychain is on, Apple syncs it to your other Apple devices. Logging out of the app does not remove it. Delete Account in the iPhone app can remove it. See our <a href="/delete-account" class="text-primary hover:underline">Account and Data Deletion</a> page.</p>

    <!-- Section 8 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">8. Passkey sign-in and encrypted key sync</h2>

    <p>On the Zap Cooking website you can use a passkey to sign in. When you create an account with a passkey, “Sign in on other devices” is on unless you turn it off. While it is on, we store an encrypted copy of your Nostr private key on our servers, along with the public key of your passkey credential, so you can sign in on your other devices with the same passkey. With that option off, the encrypted copy stays in your browser and nothing is sent to us.</p>

    <p><strong>We cannot read it.</strong> The key is encrypted on your device before it is sent, using a secret derived from your passkey that never leaves your device. What we hold is ciphertext we have no way to decrypt. Only your passkey can unlock it.</p>

    <p><strong>This means we cannot recover it for you.</strong> If you lose access to your passkey — for example, it is deleted from your password manager — we cannot restore your Nostr key, because we do not hold the means to decrypt it.</p>

    <p><strong>Accounts with only a passkey.</strong> You can create an account with a passkey and no separate backup key, as long as “Sign in on other devices” is on and the encrypted copy reached our servers. Your way back in is then your passkey, as synced by your password manager, together with this stored copy. If the copy could not be saved when you created the account, we ask you to save a backup key before finishing. We still recommend keeping a copy of your key somewhere safe; you can reveal it in Settings. If you turn “Sign in on other devices” off, save a copy of your key first — otherwise it exists only in that browser.</p>

    <p>The stored copy expires about a year after you last signed in with your passkey on any device; each passkey sign-in renews it. You can delete it at any time by turning off “Sign in on other devices” in your <a href="/settings" class="text-primary hover:underline">Settings</a>.</p>

    <p>If you do not use passkey sign-in, we store no copy of your key.</p>

    <!-- Section 9 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">9. Live video (Go live)</h2>

    <p><strong>How a stream travels.</strong> When you go live, your camera and microphone are sent from your browser to Cloudflare Stream, which delivers them to viewers in real time. Our servers set up each connection but do not receive or store the video.</p>

    <p><strong>No recording.</strong> We set up every stream on Cloudflare Stream with recording turned off, and we do not create or keep recordings of broadcasts. Cloudflare processes the audio and video as needed to deliver them to viewers in real time; any temporary processing or storage that involves is handled by Cloudflare under its own infrastructure practices and its terms with us. Anyone watching can still record or capture the stream with their own tools.</p>

    <p><strong>What we keep about a stream.</strong> For each stream we keep the host's public key, its title, any attached recipe, when it started and ended, why it ended, how many viewers joined, the most viewers watching at once, the total time viewers spent watching, the number of guest viewers admitted and turned away, the sats zapped to the stream, and the ID of the host's "Live now" note if there is one. These records are deleted 30 days after the stream ends, unless a report about it is under review (see "Reports and reviews" below) or the law requires us to keep them longer.</p>

    <p><strong>Ending the stream in other apps.</strong> When a stream is announced to other Nostr apps, your browser also signs, ahead of time, the public announcement that says the stream has ended, and sends it to us together with up to 8 of the relays you publish to. We hold both with the stream's record and publish the announcement to public Nostr relays when the stream ends, so other apps stop showing it as live even if you have closed the page. We cannot create or change that announcement ourselves. It is deleted with the stream's record.</p>

    <p><strong>Viewers.</strong> We do not keep a viewing history or a record of who watched a stream, and we do not store viewers' IP addresses or public keys with a stream. Watching does involve some limited, short-lived processing:</p>

    <ul class="list-disc pl-6 space-y-2">
      <li><strong>Membership check.</strong> If you are signed in, your browser may sign a request so we can check whether you are a member, which means you do not count toward the guest limit. The answer is used for that one decision and is not stored.</li>
      <li><strong>Watching count.</strong> While a stream plays, your browser sends a small signal about every 30 seconds so we can show how many people are watching. Each signal carries a temporary random code that your browser makes up each time the page loads. It is not linked to your account or key, and it is discarded about a minute after the signals stop. The signals are also added up into one number for the whole stream: the total time it was watched.</li>
      <li><strong>Connection information.</strong> Your IP address is used briefly, in memory, to limit how often watching signals can be sent, and is not linked to the code. Cloudflare processes connection information, including your IP address, to deliver the stream and protect it from abuse (see section 1.4).</li>
      <li><strong>Totals.</strong> With each stream's record we keep totals about the audience as a whole: how many viewers joined, the most watching at once, the total time viewers spent watching, and how many guest viewers were admitted and turned away. They say nothing about any individual viewer. In the app, the host can see how many viewers joined, the most watching at once, and the sats zapped to their stream. Zap Cooking's administrators can see all of these totals, to run the service and estimate its costs.</li>
    </ul>

    <p><strong>Monthly hosting summary.</strong> For each host we also keep a monthly summary for running the service: how many streams they hosted, for how long (in total and the longest), the total time viewers spent watching, the most viewers at once, and the sats zapped. It holds nothing about any viewer, and only Zap Cooking's administrators can see it. We keep it for 24 months and delete it when the host deletes their account.</p>

    <p><strong>Join pass.</strong> A guest viewer's browser receives a short-lived pass, valid for up to two hours, that lets it rejoin the same stream without taking another viewer place. The pass is a signed expiry time for that stream. It contains nothing about you, and we do not store it.</p>

    <p><strong>Comments and zaps.</strong> Comments on a stream are public Nostr live chat messages addressed to the stream. They are not posted as replies in your followers' feeds, but anyone can read them, including in other Nostr apps. If the host announced the stream with a "Live now" note, public replies to that note are shown in the chat too. Zaps are public zap receipts. All of these are published to relays like any other Nostr content (see "Decentralized Data and Public Content").</p>

    <p><strong>Hidden commenters.</strong> A host can hide a commenter from their streams' comments, and we can hide a commenter from all Go live comments. We keep the hidden account's public key, the scope of the hide, and when it was made, until it is undone. Hiding does not delete anything from Nostr.</p>

    <p><strong>Hosting agreement.</strong> Before you host for the first time, we ask you to confirm that you are 18 or older and to agree to the Terms of Service. We record your public key, the version of the terms you agreed to, and when. We ask again when those terms change. This record is deleted when you delete your account, unless one of your streams is under review, your account is blocked from hosting, or the record must be preserved by law.</p>

    <p><strong>Hosting access requests.</strong> If you ask for access to host, we keep your public key, any note you add, and our decision. A request is kept until we decide it, and then for 90 days.</p>

    <p><strong>Hosting blocks.</strong> If we block an account from hosting, we keep its public key and when the block was made until we remove the block. Deleting the account does not lift a block.</p>

    <p><strong>Review holds.</strong> The first report about a stream opens a review of it, and we keep a snapshot of the stream's public details as they were at that time. While the review is open, the stream's record, its reports, and our moderation log entries about it are kept past their normal deletion dates, including if the host deletes their account. A review stays open until an authorized moderator closes it; those records then return to their normal schedule, unless they must be preserved by law.</p>

    <p><strong>Legal preservation.</strong> Separately from our own reviews, when the law, legal process, or a preservation obligation requires us to keep records, we keep the relevant records we hold for as long as required. This includes the preservation that generally follows a report to NCMEC's CyberTipline, which under 18 U.S.C. § 2258A(h) is generally one year from the report. A legal preservation duty overrides our normal 30-day and 90-day deletion schedules, does not end when we close our own review, and is not ended by deleting the account. Streams are not recorded, so what we can preserve is limited to the records described in this section; public comments and zaps live on Nostr relays, which we do not control.</p>

    <p><strong>Moderation log.</strong> We log every moderation action we take on Go live (which moderator acted, what they did, the stream or account affected, and when). Entries are kept for 2 years, and longer while a review of the stream they are about is open or the law requires.</p>

    <!-- Section 10 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">10. Crash reports</h2>

    <p>The Android application can send a crash report when it encounters an error.</p>

    <p><strong>This is off unless you allow it.</strong> Each report requires your explicit confirmation before it is sent — nothing is transmitted automatically.</p>

    <p>Reports are sent as encrypted Nostr direct messages to our development team, routed through the relays <code>relay.0xchat.com</code> and <code>relay.utxo.one/chat</code>. A report contains diagnostic information about the failure and is associated with your public key.</p>

    <!-- Section 11 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">11. Data Security</h2>

    <p>We take reasonable technical and organizational measures to protect the Service and the limited information we process. These measures include encryption in transit (HTTPS), access controls, and security features provided by our infrastructure providers.</p>

    <p>In the Android application, unencrypted connections are blocked at the operating-system level. All connections to relays, media servers, and our own services use encrypted transport, and the application cannot be configured to use a plaintext connection.</p>

    <p>However, no method of transmission or storage is completely secure. Decentralized systems rely on user-controlled cryptographic keys, and the security of your identity and content ultimately depends on how you manage your keys, devices, and wallet credentials.</p>

    <!-- Section 12 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">12. Data Retention</h2>

    <p>Except where described in "AI features," "What we hold against your public key," "Reports you send us," "Surveys," and "Live video," we do not retain your user-generated content on our servers. Content published through the Nostr protocol is stored on decentralized relays and may persist on those relays even if you stop using the Service.</p>

    <p>For content on relays we operate (The Pantry), we retain content in accordance with our relay operations and moderation practices. We may remove content from our relays, but we cannot remove content from third-party relays.</p>

    <p>Payment-related records (transaction confirmations, subscription status, billing metadata) are retained for as long as reasonably necessary for accounting, fraud prevention, legal compliance, and dispute resolution purposes.</p>

    <p>Support communications are retained for as long as reasonably necessary to resolve the inquiry and for our records.</p>

    <p>Live stream records are deleted 30 days after the stream ends. Monthly hosting summaries are kept for 24 months and deleted when the host deletes their account. Reports, including reports about streams, are deleted after 90 days, except reports about child safety or illegal content outside live streams, which we may keep longer. Hosting access requests are kept until decided and then for 90 days. The Go live moderation log is kept for 2 years. While a review of a reported stream is open, that stream's record, its reports, and the log entries about it are kept until the review is closed. Hidden-commenter and hosting-block records are kept until they are removed, and deleting the account does not remove a hosting block. The hosting agreement record is kept until the account is deleted, unless one of its streams is under review or the account is blocked from hosting. Any of these may be kept longer when the law requires us to preserve them (see "Legal preservation" under "Live video").</p>

    <!-- Section 13 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">13. Children's Privacy</h2>

    <p>The Service is available to users aged 13 and older. The Market (marketplace features) and hosting live streams are restricted to users aged 18 and older. The Service is not directed to children under 13, and we do not knowingly collect personal information from children under 13.</p>

    <p>If we become aware that a user under 13 has accessed the Service, we will take reasonable steps to restrict that user's access to Zap Cooking-operated components and delete any personal information we may have inadvertently collected.</p>

    <p>If you believe a child under 13 has used the Service, please contact us at {@html SUPPORT_EMAIL}.</p>

    <p>For our policies on child sexual abuse and exploitation, including how to report it and how we respond, see our <a href="/child-safety" class="text-primary hover:underline">Child Safety Standards</a>.</p>

    <!-- Section 14 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">14. Third-Party Wallets and Payment Services</h2>

    <p>The Service may integrate with or reference third-party wallet providers (such as Spark by Breez) and payment infrastructure for Bitcoin and Lightning transactions. Zap Cooking does not operate, control, or take responsibility for any third-party wallet or payment service.</p>

    <p>Your use of any third-party wallet or payment service is governed by that provider's own terms of service and privacy policy. We encourage you to review the privacy practices of any wallet or payment provider you use.</p>

    <p>Zap Cooking does not have access to your wallet private keys, seed phrases, or the content of your Lightning or Bitcoin transactions conducted through third-party tools.</p>

    <!-- Section 15 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">15. Sponsored Placements and Boosted Content</h2>

    <p>Zap Cooking may offer paid partnerships, sponsored placements, featured listings, boosted recipes, promoted marketplace listings, and other promotional features within the Service.</p>

    <p>These features allow creators, brands, sellers, and other participants to pay for increased visibility within Zap Cooking-operated components.</p>

    <p>Zap Cooking does not use personal data for targeted advertising or user profiling in connection with these features. Sponsored and promoted placements are based on purchased placement, timing, platform design, content category, and other non-personal factors.</p>

    <p>If a payment is made for a promotional feature, Zap Cooking may process limited transaction-related information necessary to confirm payment, fulfill placement, maintain records, prevent abuse, resolve disputes, and support operation of the Service.</p>

    <p>Promotional content will be labeled with clear disclosure language such as "Promoted," "Boosted," "Sponsored," or similar wording.</p>

    <p>Zap Cooking does not provide sponsors or advertisers with users' personal information.</p>

    <!-- Section 16 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">16. International Use</h2>

    <p>The Service is operated from the United States. If you access the Service from outside the United States, you do so at your own initiative and are responsible for compliance with applicable local laws. By using the Service, you acknowledge that information may be processed and stored in the United States and other jurisdictions where our service providers operate.</p>

    <p>You can request deletion of the records we hold against your public key at any time — see our <a href="/delete-account" class="text-primary hover:underline">Account and Data Deletion</a> page. We do not currently offer a full suite of data subject access tools under non-U.S. privacy laws (such as GDPR access or portability requests), but we are committed to handling privacy inquiries in good faith. For other privacy-related requests, contact us at {@html SUPPORT_EMAIL}.</p>

    <!-- Section 17 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">17. Your Choices</h2>

    <ul class="list-disc pl-6 space-y-2">
      <li><strong>Content.</strong> You control what content you publish through the Service. Once published to decentralized relays, complete deletion may not be possible.</li>
      <li><strong>Local storage.</strong> You can clear on-device storage and cookies through your browser or device settings.</li>
      <li><strong>Wallet connections.</strong> You can disconnect or change wallet providers at any time.</li>
      <li><strong>Memberships.</strong> You can cancel paid memberships through the account settings we provide.</li>
      <li><strong>Communications.</strong> If you contact us via email, you can request deletion of your support communications.</li>
      <li><strong>Relay connections.</strong> You can choose which relays to connect to in the Zap Cooking application's relay settings.</li>
      <li><strong>Account and data deletion.</strong> You can request deletion of the records we hold against your public key — see our <a href="/delete-account" class="text-primary hover:underline">Account and Data Deletion</a> page.</li>
    </ul>

    <!-- Section 18 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">18. Changes to This Policy</h2>

    <p>We may update this Privacy Policy from time to time. If we make material changes, we will post the updated policy and revise the "Last updated" date. We may also provide notice through the Service or by other reasonable electronic means.</p>

    <p>Your continued use of the Service after the effective date of any changes constitutes acceptance of the updated Privacy Policy.</p>

    <!-- Section 19 -->
    <h2 class="text-2xl font-bold mt-8 mb-4" style="color: var(--color-text-primary)">19. Contact</h2>

    <p>If you have questions about this Privacy Policy or Zap Cooking's privacy practices, contact us at:</p>

    <ul class="list-none pl-0 space-y-2">
      <li>Website: <a href="https://zap.cooking" class="text-primary hover:underline">https://zap.cooking</a></li>
      <li>Email: {@html SUPPORT_EMAIL}</li>
    </ul>
  </div>
</article>
