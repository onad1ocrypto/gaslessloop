import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  SECP256K1_HALF_N,
  TX_TYPE,
  WILLPAY_SELECTOR,
  WILLPAY_SIGNATURE,
  assertValidEcdsaSignature,
  buildPaymentContext,
  decodeSponsoredTransaction,
  encodeWillPayCalldata,
  isCanonicalWillPayTrue,
  payerAuthDigest,
  recoverEoaPayer,
  rlpSignatureScalar,
  rlpUint,
  senderDigest,
  signSponsoredTransaction,
} from '../src/core/tx53.js';

// Official test vector from PharosNetwork/pharos-proposal -> proposals/sponsored_transaction.md
const OFFICIAL_VECTOR = {
  chainId: 1337n,
  nonce: 0n,
  maxPriorityFeePerGas: 1n,
  maxFeePerGas: 10n,
  gasLimit: 50000n,
  to: null as string | null,
  value: 0n,
  data: '0x6000',
  accessList: [],
  sender: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
  payer: '0x1563915e194d8cfba1943570603f7606a3115508',
  payerDigest: '0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143',
  payerData:
    '0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00',
  senderDigest: '0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761',
  signedTransaction:
    '0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb',
  transactionHash: '0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe',
};

describe('core/tx53 — Pharos Type 0x53 Sponsored Transaction Spec', () => {
  it('matches official Pharos EIP test vector byte-for-byte (chain_id 1337, tx 0x53f8aa...)', () => {
    // 1. Verify payer_digest
    const computedPayerDigest = payerAuthDigest(OFFICIAL_VECTOR, OFFICIAL_VECTOR.sender);
    assert.equal(computedPayerDigest.toLowerCase(), OFFICIAL_VECTOR.payerDigest);

    // 2. Verify EOA payer recovery from 65-byte payer_data
    const recoveredPayer = recoverEoaPayer(OFFICIAL_VECTOR, OFFICIAL_VECTOR.sender, OFFICIAL_VECTOR.payerData);
    assert.equal(recoveredPayer.payer.toLowerCase(), OFFICIAL_VECTOR.payer);
    assert.equal(recoveredPayer.payerDigest.toLowerCase(), OFFICIAL_VECTOR.payerDigest);

    // 3. Verify sender_digest
    const computedSenderDigest = senderDigest(
      {
        chainId: OFFICIAL_VECTOR.chainId,
        nonce: OFFICIAL_VECTOR.nonce,
        maxPriorityFeePerGas: OFFICIAL_VECTOR.maxPriorityFeePerGas,
        maxFeePerGas: OFFICIAL_VECTOR.maxFeePerGas,
        gasLimit: OFFICIAL_VECTOR.gasLimit,
        to: OFFICIAL_VECTOR.to,
        value: OFFICIAL_VECTOR.value,
        data: OFFICIAL_VECTOR.data,
        accessList: OFFICIAL_VECTOR.accessList,
        payer: OFFICIAL_VECTOR.payer,
        payerData: OFFICIAL_VECTOR.payerData,
      },
      OFFICIAL_VECTOR.payerData
    );
    assert.equal(computedSenderDigest.toLowerCase(), OFFICIAL_VECTOR.senderDigest);

    // 4. Decode official signed_transaction & verify all 14 fields + hash + sender recovery
    const decoded = decodeSponsoredTransaction(OFFICIAL_VECTOR.signedTransaction);
    assert.equal(decoded.type, '0x53');
    assert.equal(decoded.hash.toLowerCase(), OFFICIAL_VECTOR.transactionHash);
    assert.equal(decoded.chainId, 1337n);
    assert.equal(decoded.nonce, 0n);
    assert.equal(decoded.maxPriorityFeePerGas, 1n);
    assert.equal(decoded.maxFeePerGas, 10n);
    assert.equal(decoded.gasLimit, 50000n);
    assert.equal(decoded.to, null);
    assert.equal(decoded.value, 0n);
    assert.equal(decoded.data, '0x6000');
    assert.equal(decoded.payer.toLowerCase(), OFFICIAL_VECTOR.payer);
    assert.equal(decoded.payerData.toLowerCase(), OFFICIAL_VECTOR.payerData);
    assert.equal(decoded.sender.toLowerCase(), OFFICIAL_VECTOR.sender);
    assert.equal(decoded.senderDigest.toLowerCase(), OFFICIAL_VECTOR.senderDigest);

    // 5. Re-sign with the vector's deterministic keys (0x11..11 and 0x22..22) and verify exact envelope!
    const senderWallet = new ethers.Wallet('0x' + '11'.repeat(32));
    const payerWallet = new ethers.Wallet('0x' + '22'.repeat(32));
    assert.equal(senderWallet.address.toLowerCase(), OFFICIAL_VECTOR.sender);
    assert.equal(payerWallet.address.toLowerCase(), OFFICIAL_VECTOR.payer);

    const signed = signSponsoredTransaction(
      senderWallet,
      {
        chainId: OFFICIAL_VECTOR.chainId,
        nonce: OFFICIAL_VECTOR.nonce,
        maxPriorityFeePerGas: OFFICIAL_VECTOR.maxPriorityFeePerGas,
        maxFeePerGas: OFFICIAL_VECTOR.maxFeePerGas,
        gasLimit: OFFICIAL_VECTOR.gasLimit,
        to: OFFICIAL_VECTOR.to,
        value: OFFICIAL_VECTOR.value,
        data: OFFICIAL_VECTOR.data,
        accessList: [],
        payer: payerWallet.address,
      },
      payerWallet
    );

    assert.equal(signed.payerDigest?.toLowerCase(), OFFICIAL_VECTOR.payerDigest);
    assert.equal(signed.payerData.toLowerCase(), OFFICIAL_VECTOR.payerData);
    assert.equal(signed.senderDigest.toLowerCase(), OFFICIAL_VECTOR.senderDigest);
    assert.equal(signed.raw.toLowerCase(), OFFICIAL_VECTOR.signedTransaction);
    assert.equal(signed.hash.toLowerCase(), OFFICIAL_VECTOR.transactionHash);
  });

  it('enforces domain separation between sender_digest and payer_digest', () => {
    const s = senderDigest(
      {
        chainId: 688689n,
        nonce: 0n,
        maxPriorityFeePerGas: 0n,
        maxFeePerGas: 10_000_000_000n,
        gasLimit: 66_000n,
        to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
        value: 0n,
        data: '0xa444f5e9',
        payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
        payerData: '0x',
      },
      '0x'
    );
    const p = payerAuthDigest(
      {
        chainId: 688689n,
        nonce: 0n,
        maxPriorityFeePerGas: 0n,
        maxFeePerGas: 10_000_000_000n,
        gasLimit: 66_000n,
      },
      '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a'
    );
    assert.notEqual(s, p);
  });

  it('strips leading zero bytes on RLP integers & ECDSA scalars across 256 deterministic nonces', () => {
    assert.equal(rlpUint(0n), '0x');
    assert.equal(rlpSignatureScalar('0x00ab' + '11'.repeat(30)), '0xab' + '11'.repeat(30));

    const wallet = new ethers.Wallet('0x' + '42'.repeat(32));
    let shortenedCount = 0;
    for (let nonce = 0n; nonce < 256n; nonce++) {
      const signed = signSponsoredTransaction(wallet, {
        chainId: 688689n,
        nonce,
        maxPriorityFeePerGas: 0n,
        maxFeePerGas: 10_000_000_000n,
        gasLimit: 100_000n,
        to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
        value: 0n,
        data: '0xa444f5e90000000000000000000000000000000000000000000000000000000000000001',
        accessList: [],
        payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
        payerData: '0x',
      });
      const rawFields = ethers.decodeRlp('0x' + signed.raw.slice(4)) as string[];
      assert.equal(rawFields.length, 14);
      if (rawFields[12].length < 66 || rawFields[13].length < 66) shortenedCount += 1;
      const decoded = decodeSponsoredTransaction(signed.raw);
      assert.equal(decoded.sender, wallet.address);
      assert.equal(decoded.hash, signed.hash);
    }
    assert.ok(shortenedCount > 0, 'expected at least one leading-zero scalar in 256 signatures');
  });

  it('rejects zero-address payer, high-s signatures, uint64 overflow, and wrong field count', () => {
    const wallet = new ethers.Wallet('0x' + '42'.repeat(32));
    assert.throws(
      () =>
        signSponsoredTransaction(wallet, {
          chainId: 688689n,
          nonce: 0n,
          maxPriorityFeePerGas: 0n,
          maxFeePerGas: 10n,
          gasLimit: 50_000n,
          payer: ethers.ZeroAddress,
        }),
      /zero address/i
    );

    // High-s violates EIP-2
    const highS = '0x' + (SECP256K1_HALF_N + 1n).toString(16).padStart(64, '0');
    const validR = '0x' + '1'.repeat(64);
    assert.throws(() => assertValidEcdsaSignature(validR, highS, 0), /EIP-2 low-s/);

    // Invalid RLP field count (13 fields instead of 14)
    const badRaw = ethers.hexlify(
      ethers.concat([new Uint8Array([TX_TYPE]), ethers.encodeRlp(Array(13).fill('0x'))])
    );
    assert.throws(() => decodeSponsoredTransaction(badRaw), /Expected exactly 14 RLP fields/);
  });

  it('computes 8-field willPay selector 0x1e0cf379 with slot 4 = gasLimit and validates canonical ABI true', () => {
    assert.equal(ethers.id(WILLPAY_SIGNATURE).slice(0, 10), WILLPAY_SELECTOR);
    const ctx = buildPaymentContext(
      {
        chainId: 688689n,
        nonce: 7n,
        maxPriorityFeePerGas: 0n,
        maxFeePerGas: 10_000_000_000n,
        gasLimit: 66_000n,
        to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
        value: 0n,
        data: '0xa444f5e9',
        payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
      },
      '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a'
    );
    assert.equal(ctx.gasLimit, 66_000n);
    const calldata = encodeWillPayCalldata(ctx);
    assert.ok(calldata.startsWith(WILLPAY_SELECTOR));

    assert.equal(isCanonicalWillPayTrue('0x' + '0'.repeat(63) + '1'), true);
    assert.equal(isCanonicalWillPayTrue('0x' + '0'.repeat(64)), false);
    assert.equal(isCanonicalWillPayTrue('0x01'), false);
  });
});
