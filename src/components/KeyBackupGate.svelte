<script lang="ts">
  /**
   * "Save your backup key" gate, shared by every path that leads to passkey
   * enrollment: signup, Settings, and the failed-unlock dialog.
   * Renders the nsec (masked until revealed) with copy, the npub with copy,
   * and the backup-file download; dispatches `satisfied` once the user has
   * downloaded the file, completed a verified clipboard copy, or — only when
   * `allowAcknowledge` — ticked that they already hold a backup. Un-ticking
   * that box dispatches `unsatisfied` when it was the only save.
   *
   * Decision logic lives in backupGateSatisfied() (unit-tested); this file
   * is presentation only. The gate must run BEFORE enrollVault so the
   * plaintext key is still present if the user bails.
   */
  import { createEventDispatcher } from 'svelte';
  import { browser } from '$app/environment';
  import { nip19 } from 'nostr-tools';
  import Button from './Button.svelte';
  import { showToast } from '$lib/toast';
  import { hexToBytes } from '$lib/passkeyVaultCrypto';
  import { backupGateSatisfied, downloadKeysBackupFile } from '$lib/keyBackupGate';
  import { markBackupSaved } from '$lib/accountNudge';
  import { encryptPrivateKeyNip49, MIN_NIP49_PASSWORD_LENGTH } from '$lib/nip49';

  /** Session private key, 64-char hex. */
  export let nsecHex: string;
  /** Bech32 npub of the same key. */
  export let npub: string;
  /** Let an existing user self-attest an existing backup. NEVER true at signup. */
  export let allowAcknowledge = false;

  const dispatch = createEventDispatcher<{ satisfied: void; unsatisfied: void }>();

  let showPrivateKey = false;
  let downloaded = false;
  let copiedVerified = false;
  let acknowledged = false;
  let wasSatisfied = false;

  // NIP-49 encrypted export state
  let showNip49 = false;
  let nip49Password = '';
  let nip49Confirm = '';
  let nip49Result = '';
  let nip49Error = '';
  let nip49Encrypting = false;

  // Saves are per KEY, not per component lifetime. The prompt and Settings
  // stay mounted across session changes and signup can regenerate its key,
  // so a backup of key A must never satisfy the gate for key B: every
  // change of nsecHex resets the flags (the reactive block below then
  // dispatches `unsatisfied` if the gate had been satisfied).
  let trackedKey = nsecHex;
  $: if (nsecHex !== trackedKey) {
    trackedKey = nsecHex;
    showPrivateKey = false;
    downloaded = false;
    copiedVerified = false;
    acknowledged = false;
    nip49Password = '';
    nip49Confirm = '';
    nip49Result = '';
    nip49Error = '';
  }

  $: nsec = nsecHex ? nip19.nsecEncode(hexToBytes(nsecHex)) : '';
  $: satisfied = backupGateSatisfied({
    downloaded,
    copiedVerified,
    acknowledged,
    allowAcknowledge
  });
  $: if (satisfied !== wasSatisfied) {
    wasSatisfied = satisfied;
    if (satisfied) recordBackup();
    dispatch(satisfied ? 'satisfied' : 'unsatisfied');
  }

  // Remembered per account (accountNudge), so the "save a backup key" nudge
  // isn't offered for a key that's already been saved.
  function recordBackup() {
    try {
      const decoded = nip19.decode(npub);
      if (decoded.type === 'npub') markBackupSaved(decoded.data);
    } catch {
      // A bad npub only means the nudge may still show.
    }
  }

  // Returns whether the write actually landed — a rejected clipboard write
  // must not count as a saved key.
  async function copyToClipboard(text: string): Promise<boolean> {
    if (!browser) return false;
    try {
      await navigator.clipboard.writeText(text);
      showToast('success', 'Copied');
      return true;
    } catch {
      showToast('error', 'Could not copy — select the text and copy it manually');
      return false;
    }
  }

  async function copyNsec() {
    if (await copyToClipboard(nsec)) copiedVerified = true;
  }

  function download() {
    if (downloadKeysBackupFile(nsec, npub)) downloaded = true;
  }

  async function generateNip49() {
    nip49Error = '';
    nip49Result = '';
    if (nip49Password.length < MIN_NIP49_PASSWORD_LENGTH) {
      nip49Error = `Passphrase must be at least ${MIN_NIP49_PASSWORD_LENGTH} characters.`;
      return;
    }
    if (nip49Password !== nip49Confirm) {
      nip49Error = 'Passphrases do not match.';
      return;
    }
    nip49Encrypting = true;
    try {
      // Yield one frame so the button reflects busy state during scrypt derivation
      await new Promise((r) => setTimeout(r, 20));
      nip49Result = encryptPrivateKeyNip49(nsecHex, nip49Password);
    } catch (err) {
      nip49Error = err instanceof Error ? err.message : 'Encryption failed.';
    } finally {
      nip49Encrypting = false;
    }
  }

  async function copyNip49() {
    if (nip49Result && (await copyToClipboard(nip49Result))) {
      copiedVerified = true;
    }
  }

  function downloadNip49() {
    if (!browser || !nip49Result) return;
    try {
      const content = `Zap Cooking — Encrypted Nostr Key Backup (NIP-49)\n==================================================\n\nPublic Key (npub):\n${npub}\n\nEncrypted Private Key (ncryptsec1 — requires your passphrase to unlock):\n${nip49Result}\n\nGenerated: ${new Date().toISOString()}\n`;
      const blob = new Blob([content], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `zapcooking-encrypted-key-${npub.slice(0, 12)}.txt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      downloaded = true;
    } catch {
      showToast('error', 'Could not download encrypted backup file.');
    }
  }
</script>

<div class="space-y-4">
  <div>
    <p class="block text-sm font-medium mb-1" style="color: var(--color-text-primary)">
      Backup key (private)
    </p>
    {#if showPrivateKey}
      <div class="flex flex-col sm:flex-row gap-2">
        <textarea
          readonly
          value={nsec}
          rows="2"
          class="flex-1 min-w-0 input text-sm font-mono p-3"
          aria-label="Private key (nsec)"
        ></textarea>
        <button
          type="button"
          on:click={copyNsec}
          class="flex-shrink-0 px-3 py-2 bg-accent-gray hover:opacity-80 rounded-lg text-sm font-medium transition-colors"
          style="color: var(--color-text-primary)"
        >
          Copy
        </button>
      </div>
      <div class="flex items-center justify-between mt-1.5">
        <p class="text-xs text-amber-600">
          ⚠️ Anyone with this key can control your profile. Never share it.
        </p>
        <button
          type="button"
          on:click={() => (showPrivateKey = false)}
          class="text-xs text-caption hover:opacity-80 underline"
        >
          Hide
        </button>
      </div>
    {:else}
      <div class="flex flex-col sm:flex-row gap-2">
        <div
          class="flex-1 min-w-0 bg-input border rounded-lg p-3 text-sm text-caption font-mono overflow-hidden whitespace-nowrap"
          style="border-color: var(--color-input-border)"
        >
          ••••••••••••••••••••••••••••••••
        </div>
        <button
          type="button"
          on:click={() => (showPrivateKey = true)}
          class="flex-shrink-0 px-3 py-2 bg-accent-gray hover:opacity-80 rounded-lg text-sm font-medium transition-colors"
          style="color: var(--color-text-primary)"
        >
          Reveal
        </button>
      </div>
      <p class="text-xs text-caption mt-1.5">Reveal to copy and save securely</p>
    {/if}
  </div>

  <div>
    <p class="block text-sm font-medium mb-1" style="color: var(--color-text-primary)">
      Public identity (npub)
    </p>
    <div class="flex flex-col sm:flex-row gap-2">
      <input
        readonly
        value={npub}
        class="flex-1 min-w-0 input text-sm font-mono p-3"
        aria-label="Public key (npub)"
      />
      <button
        type="button"
        on:click={() => copyToClipboard(npub)}
        class="flex-shrink-0 px-3 py-2 bg-accent-gray hover:opacity-80 rounded-lg text-sm transition-colors"
        style="color: var(--color-text-primary)"
      >
        Copy
      </button>
    </div>
    <p class="text-xs text-caption mt-1.5">This is safe to share - it's your public identity</p>
  </div>

  <div class="bg-input border rounded-lg p-3" style="border-color: var(--color-input-border)">
    <p class="text-sm text-caption">Download a backup file with your keys and safety notes.</p>
    <Button on:click={download} primary={true} class="w-full mt-3">Download backup file</Button>
  </div>

  <!-- NIP-49 Password-Encrypted Export -->
  <div class="bg-input border rounded-lg p-3" style="border-color: var(--color-input-border)">
    <div class="flex items-center justify-between gap-2">
      <div>
        <p class="text-sm font-medium" style="color: var(--color-text-primary)">
          Encrypted key export (NIP-49)
        </p>
        <p class="text-xs text-caption">
          Protect your key with a passphrase (ncryptsec1…) for safer cloud or paper storage.
        </p>
      </div>
      <button
        type="button"
        on:click={() => (showNip49 = !showNip49)}
        class="text-xs text-primary hover:underline shrink-0"
      >
        {showNip49 ? 'Hide' : 'Encrypt'}
      </button>
    </div>

    {#if showNip49}
      <div class="mt-3 flex flex-col gap-2">
        <input
          type="password"
          bind:value={nip49Password}
          placeholder="Passphrase (min {MIN_NIP49_PASSWORD_LENGTH} characters)"
          class="input text-sm"
          autocomplete="new-password"
        />
        <input
          type="password"
          bind:value={nip49Confirm}
          placeholder="Confirm passphrase"
          class="input text-sm"
          autocomplete="new-password"
        />
        {#if nip49Error}
          <p class="text-xs text-red-500">{nip49Error}</p>
        {/if}
        <Button on:click={generateNip49} primary={false} disabled={nip49Encrypting}>
          {nip49Encrypting ? 'Encrypting…' : 'Generate ncryptsec1'}
        </Button>

        {#if nip49Result}
          <textarea
            readonly
            value={nip49Result}
            rows="3"
            class="input text-xs font-mono p-2 mt-1"
            aria-label="Encrypted private key (ncryptsec1)"
          ></textarea>
          <div class="flex gap-2">
            <button
              type="button"
              on:click={copyNip49}
              class="flex-1 px-3 py-2 bg-accent-gray hover:opacity-80 rounded-lg text-xs font-medium"
              style="color: var(--color-text-primary)"
            >
              Copy ncryptsec
            </button>
            <button
              type="button"
              on:click={downloadNip49}
              class="flex-1 px-3 py-2 bg-accent-gray hover:opacity-80 rounded-lg text-xs font-medium"
              style="color: var(--color-text-primary)"
            >
              Download encrypted file
            </button>
          </div>
        {/if}
      </div>
    {/if}
  </div>

  {#if allowAcknowledge}
    <label class="flex items-start gap-2 cursor-pointer">
      <input type="checkbox" bind:checked={acknowledged} class="mt-0.5" />
      <span class="text-xs text-caption">
        <span class="font-medium" style="color: var(--color-text-primary)">
          I already have my nsec backed up somewhere safe.
        </span>
      </span>
    </label>
  {/if}
</div>
