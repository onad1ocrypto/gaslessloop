import { ethers } from 'ethers';

/**
 * Pharos Native Sponsored Transaction (Type 0x53) Encoder, Signer & Decoder
 *
 * Implements the 14-field EIP-2718 envelope from `PharosNetwork/pharos-proposal`
 * (`proposals/sponsored_transaction.md`):
 *   0x53 || rlp([
 *     chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit,
 *     to, value, data, access_list, payer, payer_data, y_parity, r, s
 *   ])
 *
 * Enforces:
 * - Canonical minimal RLP integer encoding (0 -> '0x'; strips leading 0x00 on r/s)
 * - uint64 bounds on chainId, nonce, maxPriorityFeePerGas, maxFeePerGas, gasLimit
 * - Non-zero 20-byte payer address
 * - EIP-2 low-s constraint (0 < s <= secp256k1.n / 2, 0 < r < n, yParity in {0, 1})
 * - 8-field ISponsor.willPay(PaymentContext) selector 0x1e0cf379 (slot 4 = gasLimit)
 */

export const TX_TYPE = 0x53;
export const PAYER_AUTH_MAGIC = 0x00;

export const WILLPAY_SIGNATURE =
  'willPay((uint256,address,uint64,uint64,uint256,uint256,(address,uint256,bytes)[],bytes))';
export const WILLPAY_SELECTOR = '0x1e0cf379';

export const PAYMENT_CONTEXT_TUPLE =
  'tuple(uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, tuple(address to, uint256 value, bytes data)[] calls, bytes payerData)';

export const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N = SECP256K1_N / 2n;
export const MAX_UINT64 = (1n << 64n) - 1n;

export interface AccessListEntry {
  address: string;
  storageKeys: string[];
}

export interface SponsoredTxInput {
  chainId: bigint | number;
  nonce: bigint | number;
  maxPriorityFeePerGas: bigint | number;
  maxFeePerGas: bigint | number;
  gasLimit: bigint | number;
  to?: string | null;
  value?: bigint | number;
  data?: string;
  accessList?: AccessListEntry[];
  payer: string;
  payerData?: string;
}

export interface SignedSponsoredTx {
  type: '0x53';
  raw: string;
  hash: string;
  sender: string;
  payer: string;
  payerData: string;
  senderDigest: string;
  payerDigest?: string;
}

export interface DecodedSponsoredTx {
  type: '0x53';
  hash: string;
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string | null;
  value: bigint;
  data: string;
  accessList: AccessListEntry[];
  payer: string;
  payerData: string;
  yParity: 0 | 1;
  r: string;
  s: string;
  sender: string;
  senderDigest: string;
  upfrontMaxCostWei: bigint;
}

export interface PaymentCall {
  to: string;
  value: bigint;
  data: string;
}

export interface PaymentContext {
  chainId: bigint;
  sender: string;
  nonce: bigint;
  gasLimit: bigint; // Slot 4 MUST be gasLimit (not contextFlags)
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  calls: PaymentCall[];
  payerData: string;
}

const willPayIface = new ethers.Interface([
  `function willPay(${PAYMENT_CONTEXT_TUPLE} ctx) returns (bool)`,
]);

export function assertUint64(value: bigint | number, fieldName: string): bigint {
  const n = BigInt(value);
  if (n < 0n || n > MAX_UINT64) {
    throw new Error(`${fieldName} must fit unsigned 64-bit integer [0, 2^64-1], got ${n.toString()}`);
  }
  return n;
}

export function assertValidPayer(payer: string): string {
  if (!payer) {
    throw new Error('payer address is required and must be a non-zero 20-byte address');
  }
  const checksummed = ethers.getAddress(payer);
  if (checksummed === ethers.ZeroAddress) {
    throw new Error('payer must not be the zero address (TX_GAS_PAYER_AUTH_NULL)');
  }
  return checksummed;
}

export function assertValidEcdsaSignature(rHex: string, sHex: string, yParity: number, label = 'signature'): void {
  if (yParity !== 0 && yParity !== 1) {
    throw new Error(`${label}: yParity must be 0 or 1, got ${yParity}`);
  }
  const r = BigInt(rHex);
  const s = BigInt(sHex);
  if (r <= 0n || r >= SECP256K1_N) {
    throw new Error(`${label}: r out of secp256k1 range (0 < r < n)`);
  }
  if (s <= 0n || s > SECP256K1_HALF_N) {
    throw new Error(`${label}: s violates EIP-2 low-s constraint (0 < s <= n/2)`);
  }
}

export function rlpUint(value: bigint | number | string): string {
  const n = BigInt(value);
  if (n < 0n) {
    throw new Error(`Negative value cannot be RLP-encoded: ${value}`);
  }
  if (n === 0n) {
    return '0x';
  }
  let hex = n.toString(16);
  if (hex.length % 2 !== 0) {
    hex = '0' + hex;
  }
  return '0x' + hex;
}

/**
 * Strips leading 0x00 bytes from 32-byte ECDSA scalars for canonical RLP integer encoding.
 * Leaving leading zeros causes intermittent (~1/128) node TX_DECODE_FAILED rejections.
 */
export function rlpSignatureScalar(hex32: string): string {
  return rlpUint(BigInt(hex32));
}

export function rlpAddress(address?: string | null): string {
  if (address === null || address === undefined || address === '' || address === '0x') {
    return '0x';
  }
  return ethers.getAddress(address).toLowerCase();
}

export function rlpAccessList(accessList?: AccessListEntry[]): [string, string[]][] {
  return (accessList || []).map(({ address, storageKeys }) => [
    rlpAddress(address),
    (storageKeys || []).map((key) => ethers.hexlify(ethers.zeroPadValue(key, 32))),
  ]);
}

function validateTxFields(tx: SponsoredTxInput): {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string | null;
  value: bigint;
  data: string;
  accessList: AccessListEntry[];
  payer: string;
} {
  const chainId = assertUint64(tx.chainId, 'chainId');
  const nonce = assertUint64(tx.nonce, 'nonce');
  const maxPriorityFeePerGas = assertUint64(tx.maxPriorityFeePerGas, 'maxPriorityFeePerGas');
  const maxFeePerGas = assertUint64(tx.maxFeePerGas, 'maxFeePerGas');
  const gasLimit = assertUint64(tx.gasLimit, 'gasLimit');
  if (maxFeePerGas < maxPriorityFeePerGas) {
    throw new Error('maxFeePerGas must be >= maxPriorityFeePerGas');
  }
  const value = BigInt(tx.value ?? 0n);
  if (value < 0n) {
    throw new Error('value must be non-negative');
  }
  const payer = assertValidPayer(tx.payer);
  const to =
    tx.to === null || tx.to === undefined || tx.to === '' || tx.to === '0x'
      ? null
      : ethers.getAddress(tx.to);

  return {
    chainId,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to,
    value,
    data: ethers.hexlify(tx.data || '0x'),
    accessList: tx.accessList ?? [],
    payer,
  };
}

/**
 * Computes sender_digest = keccak256(0x53 || rlp([11 unsigned fields])).
 */
export function senderDigest(tx: SponsoredTxInput, payerDataBytes?: Uint8Array | string): string {
  const v = validateTxFields(tx);
  const payerDataHex = ethers.hexlify(payerDataBytes ?? tx.payerData ?? '0x');
  const payload = ethers.encodeRlp([
    rlpUint(v.chainId),
    rlpUint(v.nonce),
    rlpUint(v.maxPriorityFeePerGas),
    rlpUint(v.maxFeePerGas),
    rlpUint(v.gasLimit),
    rlpAddress(v.to),
    rlpUint(v.value),
    v.data,
    rlpAccessList(v.accessList),
    rlpAddress(v.payer),
    payerDataHex,
  ]);
  return ethers.keccak256(ethers.concat([new Uint8Array([TX_TYPE]), payload]));
}

/**
 * Computes EOA payer_digest per official EIP spec (`proposals/sponsored_transaction.md`):
 *   keccak256(0x53 || 0x00 || rlp([chain_id, sender, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit]))
 * Verified byte-for-byte against the official chain_id=1337 test vector.
 */
export function payerAuthDigest(
  tx: Pick<SponsoredTxInput, 'chainId' | 'nonce' | 'maxPriorityFeePerGas' | 'maxFeePerGas' | 'gasLimit'>,
  sender: string
): string {
  const chainId = assertUint64(tx.chainId, 'chainId');
  const nonce = assertUint64(tx.nonce, 'nonce');
  const maxPriorityFeePerGas = assertUint64(tx.maxPriorityFeePerGas, 'maxPriorityFeePerGas');
  const maxFeePerGas = assertUint64(tx.maxFeePerGas, 'maxFeePerGas');
  const gasLimit = assertUint64(tx.gasLimit, 'gasLimit');
  if (maxFeePerGas < maxPriorityFeePerGas) {
    throw new Error('maxFeePerGas must be >= maxPriorityFeePerGas');
  }
  const payload = ethers.encodeRlp([
    rlpUint(chainId),
    rlpAddress(sender),
    rlpUint(nonce),
    rlpUint(maxPriorityFeePerGas),
    rlpUint(maxFeePerGas),
    rlpUint(gasLimit),
  ]);
  return ethers.keccak256(ethers.concat([new Uint8Array([TX_TYPE, PAYER_AUTH_MAGIC]), payload]));
}

/**
 * Note on spec discrepancy: the starter-kit SKILL.md (Atlantic v0.19.0 notes) illustrates
 * a 9-field EOA digest variant including (to, value, data). We expose it separately so
 * callers can compare both explicitly without breaking the canonical EIP test vector.
 */
export function payerAuthDigestExtended9Field(
  tx: Pick<
    SponsoredTxInput,
    'chainId' | 'nonce' | 'maxPriorityFeePerGas' | 'maxFeePerGas' | 'gasLimit' | 'to' | 'value' | 'data'
  >,
  sender: string
): string {
  const payload = ethers.encodeRlp([
    rlpUint(assertUint64(tx.chainId, 'chainId')),
    rlpAddress(sender),
    rlpUint(assertUint64(tx.nonce, 'nonce')),
    rlpUint(assertUint64(tx.maxPriorityFeePerGas, 'maxPriorityFeePerGas')),
    rlpUint(assertUint64(tx.maxFeePerGas, 'maxFeePerGas')),
    rlpUint(assertUint64(tx.gasLimit, 'gasLimit')),
    rlpAddress(tx.to ?? null),
    rlpUint(BigInt(tx.value ?? 0n)),
    ethers.hexlify(tx.data || '0x'),
  ]);
  return ethers.keccak256(ethers.concat([new Uint8Array([TX_TYPE, PAYER_AUTH_MAGIC]), payload]));
}

function signDigestLowS(wallet: ethers.Wallet, digest: string): { r: string; s: string; yParity: 0 | 1 } {
  const sig = ethers.Signature.from(wallet.signingKey.sign(digest));
  const yParity = sig.yParity as 0 | 1;
  assertValidEcdsaSignature(sig.r, sig.s, yParity, 'generated signature');
  return { r: sig.r, s: sig.s, yParity };
}

/**
 * Signs a 65-byte EOA payer authorization (r || s || y_parity) over the canonical payerAuthDigest.
 */
export function signEoaPayerAuthorization(
  payerWallet: ethers.Wallet,
  tx: Pick<SponsoredTxInput, 'chainId' | 'nonce' | 'maxPriorityFeePerGas' | 'maxFeePerGas' | 'gasLimit'>,
  sender: string
): { payerData: string; payerDigest: string; payer: string } {
  const digest = payerAuthDigest(tx, sender);
  const sig = signDigestLowS(payerWallet, digest);
  const payerDataBytes = ethers.concat([
    ethers.zeroPadValue(sig.r, 32),
    ethers.zeroPadValue(sig.s, 32),
    new Uint8Array([sig.yParity]),
  ]);
  return {
    payerData: ethers.hexlify(payerDataBytes),
    payerDigest: digest,
    payer: payerWallet.address,
  };
}

/**
 * Recovers the EOA payer address from a 65-byte r || s || y_parity payerData field.
 */
export function recoverEoaPayer(
  tx: Pick<SponsoredTxInput, 'chainId' | 'nonce' | 'maxPriorityFeePerGas' | 'maxFeePerGas' | 'gasLimit'>,
  sender: string,
  payerDataHex: string
): { payer: string; payerDigest: string } {
  const bytes = ethers.getBytes(payerDataHex);
  if (bytes.length !== 65) {
    throw new Error(`EOA payer_data must be exactly 65 bytes, got ${bytes.length}`);
  }
  const r = ethers.hexlify(bytes.slice(0, 32));
  const s = ethers.hexlify(bytes.slice(32, 64));
  const yParityRaw = bytes[64];
  assertValidEcdsaSignature(r, s, yParityRaw, 'EOA payer signature');
  const yParity = yParityRaw as 0 | 1;
  const digest = payerAuthDigest(tx, sender);
  const payer = ethers.recoverAddress(digest, { r, s, yParity });
  return { payer, payerDigest: digest };
}

/**
 * Offline signs a Pharos type 0x53 sponsored transaction.
 * - Contract payer: omit `payerWallet`; `tx.payerData` defaults to `'0x'`.
 * - EOA payer: pass `payerWallet` (and omit `tx.payerData`); signs 65-byte EOA authorization automatically.
 */
export function signSponsoredTransaction(
  senderWallet: ethers.Wallet,
  tx: SponsoredTxInput,
  payerWallet?: ethers.Wallet | null
): SignedSponsoredTx {
  const v = validateTxFields(tx);

  let payerDataHex: string;
  let computedPayerDigest: string | undefined;

  if (payerWallet && tx.payerData === undefined) {
    if (payerWallet.address.toLowerCase() !== v.payer.toLowerCase()) {
      throw new Error(`payerWallet address ${payerWallet.address} does not match tx.payer ${v.payer}`);
    }
    const auth = signEoaPayerAuthorization(payerWallet, v, senderWallet.address);
    payerDataHex = auth.payerData;
    computedPayerDigest = auth.payerDigest;
  } else {
    payerDataHex = ethers.hexlify(tx.payerData ?? '0x');
  }

  const sDigest = senderDigest({ ...v, payerData: payerDataHex }, payerDataHex);
  const sig = signDigestLowS(senderWallet, sDigest);

  const rawBytes = ethers.concat([
    new Uint8Array([TX_TYPE]),
    ethers.encodeRlp([
      rlpUint(v.chainId),
      rlpUint(v.nonce),
      rlpUint(v.maxPriorityFeePerGas),
      rlpUint(v.maxFeePerGas),
      rlpUint(v.gasLimit),
      rlpAddress(v.to),
      rlpUint(v.value),
      v.data,
      rlpAccessList(v.accessList),
      rlpAddress(v.payer),
      payerDataHex,
      rlpUint(sig.yParity),
      rlpSignatureScalar(sig.r),
      rlpSignatureScalar(sig.s),
    ]),
  ]);

  return {
    type: '0x53',
    raw: ethers.hexlify(rawBytes),
    hash: ethers.keccak256(rawBytes),
    sender: senderWallet.address,
    payer: v.payer,
    payerData: payerDataHex,
    senderDigest: sDigest,
    ...(computedPayerDigest ? { payerDigest: computedPayerDigest } : {}),
  };
}

/**
 * Decodes a signed raw 0x53 envelope, verifies structural/EIP-2 constraints,
 * and recovers the cryptographic sender.
 */
export function decodeSponsoredTransaction(rawHex: string): DecodedSponsoredTx {
  const bytes = ethers.getBytes(rawHex);
  if (bytes.length < 2 || bytes[0] !== TX_TYPE) {
    throw new Error(`Expected type 0x53 prefix, got 0x${bytes[0]?.toString(16) ?? 'empty'}`);
  }
  const fields = ethers.decodeRlp(ethers.hexlify(bytes.slice(1)));
  if (!Array.isArray(fields) || fields.length !== 14) {
    throw new Error(`Expected exactly 14 RLP fields in 0x53 envelope, got ${Array.isArray(fields) ? fields.length : 'non-list'}`);
  }

  const toBig = (val: unknown, name: string): bigint => {
    if (typeof val !== 'string') throw new Error(`Field ${name} must be bytes`);
    return val === '0x' ? 0n : BigInt(val);
  };

  const chainId = assertUint64(toBig(fields[0], 'chainId'), 'chainId');
  const nonce = assertUint64(toBig(fields[1], 'nonce'), 'nonce');
  const maxPriorityFeePerGas = assertUint64(toBig(fields[2], 'maxPriorityFeePerGas'), 'maxPriorityFeePerGas');
  const maxFeePerGas = assertUint64(toBig(fields[3], 'maxFeePerGas'), 'maxFeePerGas');
  const gasLimit = assertUint64(toBig(fields[4], 'gasLimit'), 'gasLimit');
  if (maxFeePerGas < maxPriorityFeePerGas) {
    throw new Error('Decoded tx violates maxFeePerGas >= maxPriorityFeePerGas');
  }

  const toRaw = fields[5];
  if (typeof toRaw !== 'string') throw new Error('Field to must be bytes');
  const to = toRaw === '0x' ? null : ethers.getAddress(toRaw);

  const value = toBig(fields[6], 'value');
  const data = String(fields[7]);

  if (!Array.isArray(fields[8])) throw new Error('Field accessList must be an RLP list');
  const accessList: AccessListEntry[] = fields[8].map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2 || !Array.isArray(entry[1])) {
      throw new Error('Malformed accessList entry');
    }
    return {
      address: ethers.getAddress(String(entry[0])),
      storageKeys: entry[1].map((k) => ethers.hexlify(String(k))),
    };
  });

  const payerRaw = fields[9];
  if (typeof payerRaw !== 'string' || ethers.getBytes(payerRaw).length !== 20) {
    throw new Error('payer must be exactly 20 bytes');
  }
  const payer = assertValidPayer(payerRaw);
  const payerData = String(fields[10]);

  const yParityBig = toBig(fields[11], 'yParity');
  if (yParityBig !== 0n && yParityBig !== 1n) {
    throw new Error(`Invalid yParity: ${yParityBig.toString()}`);
  }
  const yParity = Number(yParityBig) as 0 | 1;

  const rRaw = String(fields[12]);
  const sRaw = String(fields[13]);
  // Check canonical minimal scalar encoding (no leading zero bytes)
  if ((rRaw.length > 2 && rRaw.startsWith('0x00')) || (sRaw.length > 2 && sRaw.startsWith('0x00'))) {
    throw new Error('Non-canonical RLP signature scalar: leading zero byte present');
  }
  const r = ethers.zeroPadValue(rRaw === '0x' ? '0x00' : rRaw, 32);
  const s = ethers.zeroPadValue(sRaw === '0x' ? '0x00' : sRaw, 32);
  assertValidEcdsaSignature(r, s, yParity, 'sender signature');

  const preimage = ethers.keccak256(
    ethers.concat([new Uint8Array([TX_TYPE]), ethers.encodeRlp(fields.slice(0, 11))])
  );
  const sender = ethers.recoverAddress(preimage, { r, s, yParity });

  return {
    type: '0x53',
    hash: ethers.keccak256(bytes),
    chainId,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to,
    value,
    data,
    accessList,
    payer,
    payerData,
    yParity,
    r,
    s,
    sender,
    senderDigest: preimage,
    upfrontMaxCostWei: gasLimit * maxFeePerGas,
  };
}

/**
 * Builds the exact 8-field PaymentContext the Pharos node passes to ISponsor.willPay(ctx).
 * Slot 4 is gasLimit (uint64).
 */
export function buildPaymentContext(tx: SponsoredTxInput, sender: string): PaymentContext {
  const v = validateTxFields(tx);
  return {
    chainId: v.chainId,
    sender: ethers.getAddress(sender),
    nonce: v.nonce,
    gasLimit: v.gasLimit,
    maxFeePerGas: v.maxFeePerGas,
    maxPriorityFeePerGas: v.maxPriorityFeePerGas,
    calls: [
      {
        to: v.to ?? ethers.ZeroAddress,
        value: v.value,
        data: v.data,
      },
    ],
    payerData: ethers.hexlify(tx.payerData ?? '0x'),
  };
}

export function encodeWillPayCalldata(ctx: PaymentContext): string {
  const encoded = willPayIface.encodeFunctionData('willPay', [ctx]);
  if (!encoded.toLowerCase().startsWith(WILLPAY_SELECTOR)) {
    throw new Error(`willPay selector mismatch: expected ${WILLPAY_SELECTOR}, got ${encoded.slice(0, 10)}`);
  }
  return encoded;
}

export function isCanonicalWillPayTrue(returnHex: string): boolean {
  return /^0x0{63}1$/i.test(returnHex);
}
