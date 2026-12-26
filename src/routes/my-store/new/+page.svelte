<script lang="ts">
	import { goto } from '$app/navigation';
	import { ndk, userPublickey } from '$lib/nostr';
	import { publishProduct } from '$lib/marketplace/products';
	import { fetchKitchenByPubkey } from '$lib/marketplace/kitchens';
	import type { ProductFormData } from '$lib/marketplace/types';
	import type { CurrencyCode } from '$lib/currencyStore';
	import ProductForm from '../../../components/marketplace/ProductForm.svelte';
	import SellerAcknowledgmentModal from '../../../components/marketplace/SellerAcknowledgmentModal.svelte';
	import StoreGate from '../../../components/marketplace/StoreGate.svelte';
	import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';

	const SELLER_ACK_KEY = 'zc_seller_ack';

	let open = false;
	let needsAcknowledgment = false;
	let isSubmitting = false;
	let error: string | null = null;
	let storeCurrency: CurrencyCode = 'USD';

	async function handleOpen() {
		// Check if seller has already acknowledged marketplace terms
		needsAcknowledgment = !localStorage.getItem(SELLER_ACK_KEY);
		// Fetch store's default currency
		try {
			const kitchen = await fetchKitchenByPubkey($ndk, $userPublickey);
			if (kitchen?.defaultCurrency) {
				storeCurrency = kitchen.defaultCurrency;
			}
		} catch {
			// Non-critical — default to USD
		}
	}

	async function handleSubmit(event: CustomEvent<ProductFormData>) {
		const formData = event.detail;
		isSubmitting = true;
		error = null;

		try {
			const result = await publishProduct($ndk, formData);

			if (result.success) {
				// Redirect to my-store dashboard
				goto('/my-store');
			} else {
				error = result.error || 'Failed to publish product';
			}
		} catch (e) {
			console.error('[NewProduct] Failed to publish:', e);
			error = e instanceof Error ? e.message : 'Failed to publish product';
		} finally {
			isSubmitting = false;
		}
	}

	function handleCancel() {
		goto('/my-store');
	}
</script>

<svelte:head>
	<title>New Product | zap.cooking</title>
</svelte:head>

<div class="new-product-page max-w-2xl mx-auto px-4 py-6">
	<!-- Back link -->
	<a
		href="/my-store"
		class="inline-flex items-center gap-2 mb-6 text-sm hover:underline"
		style="color: var(--color-text-secondary)"
	>
		<ArrowLeftIcon size={16} />
		Back to My Store
	</a>

	<!-- Header -->
	<h1 class="text-2xl font-bold mb-6" style="color: var(--color-text-primary)">
		{open ? 'Create New Product' : 'My Store'}
	</h1>

	<StoreGate bind:open on:open={handleOpen}>
	{#if needsAcknowledgment}
		<SellerAcknowledgmentModal on:accept={() => {
			const record = JSON.stringify({ npub: $userPublickey, timestamp: Date.now() });
			localStorage.setItem(SELLER_ACK_KEY, record);
			needsAcknowledgment = false;
		}} />

	{:else}
		{#if error}
			<div class="mb-6 p-4 rounded-xl bg-red-500/10 border border-red-500/30">
				<p class="text-[var(--color-danger)] text-sm">{error}</p>
			</div>
		{/if}

		<ProductForm
			{isSubmitting}
			defaultCurrency={storeCurrency}
			on:submit={handleSubmit}
			on:cancel={handleCancel}
		/>
	{/if}
	</StoreGate>
</div>
