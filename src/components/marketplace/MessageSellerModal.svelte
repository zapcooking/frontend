<script lang="ts">
	/**
	 * MessageSellerModal — messaging-first product modal.
	 *
	 * Opened when the buyer clicks the 💬 icon on a product card, OR when
	 * ProductViewModal dispatches `message` after a successful purchase. The
	 * primary UI is a DM composer (NIP-17 when the seller has an inbox for it and
	 * the buyer's login supports it, otherwise NIP-04);
	 * an instant-buy action is available as a secondary affordance and, when
	 * used, pre-fills a post-purchase DM with shipping ask/thanks.
	 */
	import { nip19 } from 'nostr-tools';
	import { browser } from '$app/environment';
	import { onMount, tick } from 'svelte';
	import Modal from '../Modal.svelte';
	import Button from '../Button.svelte';
	import CustomAvatar from '../CustomAvatar.svelte';
	import CustomName from '../CustomName.svelte';
	import CheckIcon from 'phosphor-svelte/lib/Check';
	import PaperPlaneTiltIcon from 'phosphor-svelte/lib/PaperPlaneTilt';
	import LockSimpleIcon from 'phosphor-svelte/lib/LockSimple';
	import LockSimpleOpenIcon from 'phosphor-svelte/lib/LockSimpleOpen';
	import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
	import TrustBadge from './TrustBadge.svelte';
	import PriceDisplay from './PriceDisplay.svelte';
	import PaymentActionPanel from './PaymentActionPanel.svelte';
	import type { Product } from '$lib/marketplace/types';
	import { resolveCommerceState, isInstantCheckout } from '$lib/marketplace/commerceState';
	import { getImageOrPlaceholder } from '$lib/placeholderImages';
	import { formatPrice, formatSats } from '$lib/currencyConversion';
	import { userPublickey } from '$lib/nostr';
	import { sendDirectMessage, sendNip04DirectMessage, isNip17Supported } from '$lib/nip17';
	import { createDmProtocol } from '$lib/dmProtocol';
	import { addMessage } from '$lib/stores/messages';
	import OwnCopyNotice from '$lib/components/messages/OwnCopyNotice.svelte';
	import { createProductPaymentController } from '$lib/marketplace/productPayment';

	// Dynamic imports for browser-only modules
	let hasEncryptionSupport: (() => boolean) | null = null;
	let encryptionServiceLoaded = false;
	let encryptionDebugInfo: { signerType: string; hasWindowNostr: boolean; hasPrivateKey: boolean; hasNip04: boolean; hasNip44: boolean } | null = null;

	onMount(async () => {
		const encryptionService = await import('$lib/encryptionService');
		hasEncryptionSupport = encryptionService.hasEncryptionSupport;
		encryptionServiceLoaded = true;

		const ndkInstance = (await import('$lib/nostr')).ndk;
		const { get } = await import('svelte/store');
		const ndk = get(ndkInstance);
		const signer = ndk?.signer;
		const nostr = (window as any).nostr;

		encryptionDebugInfo = {
			signerType: signer?.constructor?.name || 'none',
			hasWindowNostr: !!nostr,
			hasPrivateKey: !!localStorage.getItem('nostrcooking_privateKey'),
			hasNip04: !!(nostr?.nip04?.encrypt),
			hasNip44: !!(nostr?.nip44?.encrypt)
		};
	});

	export let open = false;
	export let product: Product;
	export let trustRank: number | undefined = undefined;
	export let personalized: boolean = false;

	const payment = createProductPaymentController();
	const { paymentSats, paymentState, paymentError, resolvingLightning, resolvedLightningAddress, copiedLightning } = payment;

	$: commerceState = resolveCommerceState(product);
	$: canInstantBuy = isInstantCheckout(commerceState);

	// Drive controller sync reactively from props.
	$: payment.sync(product, open);

	$: nativePriceDisplay = product ? formatPrice(product.price, product.currency) : '';
	$: paymentLabel =
		$paymentSats !== null
			? formatSats($paymentSats)
			: open && product && product.price > 0
				? 'Calculating...'
				: nativePriceDisplay;

	// DM states
	let dmMessage = '';
	let sendingDm = false;
	let dmSent = false;
	let sentId = '';
	let dmError = '';
	const sendProtocol = createDmProtocol();
	// Every product card mounts this modal, so only look the seller up once it opens.
	$: if (open && product?.pubkey) sendProtocol.start(product.pubkey, $userPublickey);
	let messageInput: HTMLTextAreaElement;

	// Full details toggle
	let showFullDetails = false;

	// Checked again on open and on a format change: the login may not have been
	// ready when the card mounted.
	$: nip17Available = checkNip17Available(open, $sendProtocol);

	function checkNip17Available(..._recheckOn: unknown[]): boolean {
		return isNip17Supported().supported;
	}

	$: npub = product?.pubkey ? nip19.npubEncode(product.pubkey) : '';
	$: canSendDm = browser && $userPublickey && encryptionServiceLoaded && hasEncryptionSupport?.();

	$: imageUrl = product?.images?.[0]
		? getImageOrPlaceholder(product.images[0], product.id)
		: getImageOrPlaceholder(undefined, product.id);

	// Post-purchase DM
	$: postPurchaseDmMessage = `Hey! I just paid for "${product?.title}" (${paymentLabel}).${product?.requiresShipping ? '\n\nShipping address:\n[Your address here]' : ''}\n\nThanks!`;

	// Track whether user has typed in the message box
	let userEditedMessage = false;

	// Reset / initialize on open/close (payment state handled by controller.sync)
	$: if (!open) {
		dmMessage = '';
		dmSent = false;
		dmError = '';
		showFullDetails = false;
		userEditedMessage = false;
	} else if (open && product?.title && !userEditedMessage) {
		// Pre-fill once the product title is available
		dmMessage = `Hey \u2014 is "${product.title}" still available?`;
		tick().then(() => {
			messageInput?.focus();
		});
	}

	function handlePayClick() {
		payment.handlePayment(product, {
			onSuccess: () => {
				setTimeout(() => {
					dmMessage = postPurchaseDmMessage;
				}, 1000);
			},
			onExternalLaunch: () => {
				open = false;
			},
			onExternalPaid: () => {
				open = true;
				dmMessage = postPurchaseDmMessage;
			},
			onExternalCancelled: () => {
				open = true;
			}
		});
	}

	async function sendDm() {
		if (!product?.pubkey || !dmMessage.trim()) return;

		sendingDm = true;
		dmError = '';
		const account = $userPublickey;

		try {
			const fullMessage = dmMessage.trim() + '\n\nDiscovered on zap.cooking \uD83C\uDF73\u26A1\uFE0F';
			const message =
				$sendProtocol === 'nip17'
					? await sendDirectMessage(product.pubkey, fullMessage)
					: await sendNip04DirectMessage(product.pubkey, fullMessage);
			// In Messages too, where a copy that wasn't saved can still be saved later.
			addMessage(message, account);
			sentId = message.id;
			dmSent = true;
			dmMessage = '';
		} catch (e) {
			dmError = e instanceof Error ? e.message : 'Failed to send message';
		} finally {
			sendingDm = false;
		}
	}

	async function recheckEncryption() {
		const encryptionService = await import('$lib/encryptionService');
		hasEncryptionSupport = encryptionService.hasEncryptionSupport;

		const ndkModule = await import('$lib/nostr');
		const { get } = await import('svelte/store');
		const ndkInstance = get(ndkModule.ndk);
		const signer = ndkInstance?.signer;
		const nostr = (window as any).nostr;

		encryptionDebugInfo = {
			signerType: signer?.constructor?.name || 'none',
			hasWindowNostr: !!nostr,
			hasPrivateKey: !!localStorage.getItem('nostrcooking_privateKey'),
			hasNip04: !!(nostr?.nip04?.encrypt),
			hasNip44: !!(nostr?.nip44?.encrypt)
		};
	}
</script>

<Modal bind:open>
	<span slot="title"></span>

	<div class="flex flex-col gap-4">

		<!-- ═══ Seller ═══ -->
		<div class="flex items-center gap-3">
			<CustomAvatar pubkey={product?.pubkey || ''} size={44} className="flex-shrink-0" />
			<div class="flex flex-col flex-1 min-w-0">
				<span class="font-semibold truncate" style="color: var(--color-text-primary)">
					<CustomName pubkey={product?.pubkey || ''} />
				</span>
				<span class="text-xs" style="color: var(--color-text-secondary)">Seller</span>
			</div>
			<TrustBadge rank={trustRank} {personalized} />
		</div>

		<!-- ═══ Product summary card ═══ -->
		<div class="flex gap-3 p-3 rounded-xl" style="background-color: var(--color-light-input-bg, var(--color-bg-tertiary));">
			<img
				src={imageUrl}
				alt={product?.title}
				class="w-16 h-16 rounded-lg object-cover flex-shrink-0"
			/>
			<div class="flex flex-col justify-center min-w-0 flex-1">
				<span class="text-sm font-semibold leading-tight line-clamp-2" style="color: var(--color-text-primary)">
					{product?.title}
				</span>
				{#if product && product.price > 0}
					<PriceDisplay price={product.price} currency={product.currency} size="xs" />
				{/if}
			</div>
		</div>

		<!-- ═══ Message area (primary focus) ═══ -->
		{#if dmSent}
			<div class="flex flex-col items-center gap-3 py-6">
				<div class="w-14 h-14 rounded-full flex items-center justify-center bg-emerald-500/20">
					<CheckIcon size={28} weight="bold" class="text-emerald-400" />
				</div>
				<p class="text-sm font-medium text-emerald-400">Message sent!</p>
				<OwnCopyNotice messageId={sentId} />
			</div>
		{:else if canSendDm}
			<div class="flex flex-col gap-2">
				<textarea
					bind:this={messageInput}
					bind:value={dmMessage}
					on:input={() => (userEditedMessage = true)}
					rows="3"
					class="w-full p-3 rounded-xl text-sm resize-none"
					style="background-color: var(--color-bg-secondary); color: var(--color-text-primary); border: 1px solid color-mix(in srgb, var(--color-primary) 25%, transparent);"
					placeholder="Write a message..."
				/>

				{#if dmError}
					<p class="text-xs text-[var(--color-danger)]">{dmError}</p>
				{/if}

				<!-- Send button (primary CTA) -->
				<Button on:click={sendDm} disabled={sendingDm || !dmMessage.trim()} class="w-full py-3">
					{#if sendingDm}
						<span class="flex items-center justify-center gap-2">
							<svg class="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
								<circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
								<path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
							</svg>
							Sending...
						</span>
					{:else}
						<span class="flex items-center justify-center gap-2">
							<PaperPlaneTiltIcon size={18} weight="fill" />
							Send Message
						</span>
					{/if}
				</Button>

				<!-- Protocol toggle (tucked away) -->
				<div class="flex items-center justify-between px-1">
					<div class="flex items-center gap-1.5">
						{#if $sendProtocol === 'nip17'}
							<LockSimpleIcon class="w-3 h-3" weight="bold" style="color: rgba(167, 139, 250, 0.8);" />
							<span class="text-[10px]" style="color: rgba(167, 139, 250, 0.8);">Private</span>
						{:else}
							<LockSimpleOpenIcon class="w-3 h-3" weight="bold" style="color: rgba(249, 115, 22, 0.5);" />
							<span class="text-[10px]" style="color: rgba(249, 115, 22, 0.5);">Compatible</span>
						{/if}
					</div>
					<button
						type="button"
						on:click|stopPropagation={sendProtocol.toggle}
						class="relative flex items-center w-[60px] h-6 rounded-full cursor-pointer transition-colors duration-200"
						style={$sendProtocol === 'nip17'
							? 'background-color: rgba(124, 58, 237, 0.25);'
							: 'background-color: rgba(249, 115, 22, 0.15);'}
						disabled={!nip17Available && $sendProtocol === 'nip04'}
					>
						<span
							class="absolute top-0.5 h-5 w-[28px] rounded-full transition-all duration-200 shadow-sm"
							style="left: {$sendProtocol === 'nip17' ? '30px' : '2px'};
								background-color: {$sendProtocol === 'nip17'
								? 'rgba(124, 58, 237, 0.9)'
								: 'rgba(249, 115, 22, 0.8)'};"
						></span>
						<span class="relative z-10 w-1/2 text-center text-[8px] font-semibold"
							style="color: {$sendProtocol === 'nip04' ? '#fff' : 'rgba(249, 115, 22, 0.5)'};">04</span>
						<span class="relative z-10 w-1/2 text-center text-[8px] font-semibold"
							style="color: {$sendProtocol === 'nip17' ? '#fff' : 'rgba(167, 139, 250, 0.5)'};">17</span>
					</button>
				</div>
			</div>
		{:else}
			<!-- Not logged in / no encryption -->
			<div class="text-sm p-4 rounded-xl" style="background-color: var(--color-light-input-bg, var(--color-bg-tertiary)); color: var(--color-text-secondary);">
				{#if !$userPublickey}
					<p>Log in to message this seller.</p>
				{:else if !encryptionServiceLoaded}
					<p>Loading...</p>
				{:else}
					<p class="mb-2">Unable to send encrypted messages from this session.</p>
					<button
						type="button"
						on:click={recheckEncryption}
						class="text-xs text-primary hover:text-primary underline"
					>
						Retry
					</button>
				{/if}
			</div>
		{/if}

		<!-- ═══ Payment (instant buy) ═══ -->
		<PaymentActionPanel
			{canInstantBuy}
			paymentState={$paymentState}
			paymentError={$paymentError}
			{paymentLabel}
			resolvingLightning={$resolvingLightning}
			resolvedLightningAddress={$resolvedLightningAddress}
			copiedLightning={$copiedLightning}
			on:pay={handlePayClick}
			on:copy={() => payment.copyLightning()}
			on:retry={() => payment.reset()}
		/>

		<!-- ═══ View full details (expandable) ═══ -->
		<button
			type="button"
			on:click={() => (showFullDetails = !showFullDetails)}
			class="flex items-center justify-center gap-1.5 py-2 text-xs font-medium transition-colors"
			style="color: var(--color-text-secondary);"
		>
			{showFullDetails ? 'Hide details' : 'View full details'}
			<CaretDownIcon
				size={12}
				class="transition-transform duration-200"
				style="transform: rotate({showFullDetails ? '180deg' : '0deg'});"
			/>
		</button>

		{#if showFullDetails}
			<div class="flex flex-col gap-4 pt-1">
				<!-- Full image -->
				{#if product?.images?.length}
					<div class="relative aspect-video rounded-xl overflow-hidden" style="background-color: var(--color-light-input-bg, var(--color-bg-tertiary));">
						<img
							src={imageUrl}
							alt={product?.title}
							class="w-full h-full object-cover"
						/>
					</div>
				{/if}

				{#if product?.summary}
					<p class="text-sm" style="color: var(--color-text-secondary)">{product.summary}</p>
				{/if}

				{#if product?.description}
					<div class="text-sm whitespace-pre-wrap" style="color: var(--color-text-primary)">
						{product.description}
					</div>
				{/if}

				{#if product?.location}
					<p class="text-xs" style="color: var(--color-text-secondary)">Ships from {product.location}</p>
				{/if}
			</div>
		{/if}
	</div>
</Modal>
