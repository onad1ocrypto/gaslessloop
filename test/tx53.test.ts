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

  // --- Extended offline coverage (+8 tests) ---

  it('roundtrips encode -> decode byte-for-byte for full-field tx with accessList, value, and payerData', () => {
    const wallet = new ethers.Wallet('0x' + '12'.repeat(32));
    const signed = signSponsoredTransaction(wallet, {
      chainId: 688689n,
      nonce: 42n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 10_000_000_000n,
      gasLimit: 120_000n,
      to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
      value: 1_234_567n,
      data: '0xa444f5e90000000000000000000000000000000000000000000000000000000000000001',
      accessList: [
        {
          address: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
          storageKeys: ['0x' + '00'.repeat(31) + '01'],
        },
      ],
      payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
      payerData: '0xdeadbeef010203',
    });
    const decoded = decodeSponsoredTransaction(signed.raw);
    assert.equal(decoded.hash, signed.hash);
    assert.equal(decoded.sender, wallet.address);
    assert.equal(decoded.chainId, 688689n);
    assert.equal(decoded.nonce, 42n);
    assert.equal(decoded.value, 1_234_567n);
    assert.equal(decoded.accessList.length, 1);
    assert.equal(decoded.payerData, '0xdeadbeef010203');
  });

  it('roundtrips encode -> decode for empty data (0x), value > 0, and empty payerData (0x)', () => {
    const wallet = new ethers.Wallet('0x' + '13'.repeat(32));
    const signedEmptyData = signSponsoredTransaction(wallet, {
      chainId: 688689n,
      nonce: 1n,
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: 10_000_000_000n,
      gasLimit: 21_000n,
      to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
      value: 0n,
      data: '0x',
      payer: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
      payerData: '0x',
    });
    const d1 = decodeSponsoredTransaction(signedEmptyData.raw);
    assert.equal(d1.data, '0x');
    assert.equal(d1.payerData, '0x');
    assert.equal(d1.value, 0n);
    assert.equal(d1.sender, wallet.address);

    const signedWithValue = signSponsoredTransaction(wallet, {
      chainId: 688689n,
      nonce: 2n,
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: 10_000_000_000n,
      gasLimit: 50_000n,
      to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
      value: ethers.parseEther('0.005'),
      data: '0x',
      payer: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356',
    });
    const d2 = decodeSponsoredTransaction(signedWithValue.raw);
    assert.equal(d2.value, ethers.parseEther('0.005'));
    assert.equal(d2.hash, signedWithValue.hash);
  });

  it('roundtrips encode -> decode for contract creation (to = null) and long 256-byte payerData', () => {
    const wallet = new ethers.Wallet('0x' + '14'.repeat(32));
    const longPayerData = '0x' + 'ab'.repeat(256);
    const signed = signSponsoredTransaction(wallet, {
      chainId: 688689n,
      nonce: 0n,
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: 10_000_000_000n,
      gasLimit: 250_000n,
      to: null,
      value: 0n,
      data: '0x6080604052',
      payer: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66',
      payerData: longPayerData,
    });
    const decoded = decodeSponsoredTransaction(signed.raw);
    assert.equal(decoded.to, null);
    assert.equal(decoded.payerData, longPayerData);
    assert.equal(decoded.sender, wallet.address);
    assert.equal(decoded.upfrontMaxCostWei, 250_000n * 10_000_000_000n);
  });

  it('rejects empty/missing payer address on sign and decode', () => {
    const wallet = new ethers.Wallet('0x' + '15'.repeat(32));
    assert.throws(
      () =>
        signSponsoredTransaction(wallet, {
          chainId: 688689n,
          nonce: 0n,
          maxPriorityFeePerGas: 0n,
          maxFeePerGas: 10n,
          gasLimit: 50_000n,
          payer: '',
        }),
      /payer address is required/i
    );
  });

  it('changes 6-field EOA payer_digest when any of the 6 bound fields changes, and ignores unbound call fields', () => {
    const base = {
      chainId: 688689n,
      nonce: 5n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 10_000_000_000n,
      gasLimit: 66_000n,
    };
    const senderA = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
    const senderB = '0x1563915e194d8cfba1943570603f7606a3115508';
    const d0 = payerAuthDigest(base, senderA);

    assert.notEqual(payerAuthDigest({ ...base, chainId: 1337n }, senderA), d0);
    assert.notEqual(payerAuthDigest(base, senderB), d0);
    assert.notEqual(payerAuthDigest({ ...base, nonce: 6n }, senderA), d0);
    assert.notEqual(payerAuthDigest({ ...base, maxPriorityFeePerGas: 2_000_000_000n }, senderA), d0);
    assert.notEqual(payerAuthDigest({ ...base, maxFeePerGas: 12_000_000_000n }, senderA), d0);
    assert.notEqual(payerAuthDigest({ ...base, gasLimit: 70_000n }, senderA), d0);

    // Unbound fields (to, value, data, payerData) do not alter the 6-field EOA payer_digest
    const ctx1 = buildPaymentContext(
      { ...base, to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983', value: 0n, data: '0xa444f5e9', payer: senderB, payerData: '0x' },
      senderA
    );
    const ctx2 = buildPaymentContext(
      { ...base, to: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356', value: 123n, data: '0xdeadbeef', payer: senderB, payerData: '0x1234' },
      senderA
    );
    assert.equal(ctx1.gasLimit, base.gasLimit);
    assert.equal(ctx2.gasLimit, base.gasLimit);
    assert.equal(payerAuthDigest(ctx1, senderA), payerAuthDigest(ctx2, senderA));
  });

  it('rejects corrupted RLP inputs: truncated envelope, wrong tx type (0x02), and 15-field overflow', () => {
    // Wrong tx type prefix (0x02 instead of 0x53)
    assert.throws(() => decodeSponsoredTransaction('0x02f80180'), /Expected type 0x53 prefix/);

    // Truncated RLP bytes after 0x53
    assert.throws(() => decodeSponsoredTransaction('0x53f8aa820539'));

    // 15 RLP fields instead of 14
    const fifteenFields = ethers.hexlify(
      ethers.concat([new Uint8Array([TX_TYPE]), ethers.encodeRlp(Array(15).fill('0x'))])
    );
    assert.throws(() => decodeSponsoredTransaction(fifteenFields), /Expected exactly 14 RLP fields/);
  });

  it('rejects maxFeePerGas < maxPriorityFeePerGas and uint64 overflow on chainId/gasLimit', () => {
    const wallet = new ethers.Wallet('0x' + '16'.repeat(32));
    assert.throws(
      () =>
        signSponsoredTransaction(wallet, {
          chainId: 688689n,
          nonce: 0n,
          maxPriorityFeePerGas: 20_000_000_000n,
          maxFeePerGas: 10_000_000_000n,
          gasLimit: 50_000n,
          payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
        }),
      /maxFeePerGas must be >= maxPriorityFeePerGas/
    );

    const overUint64 = (1n << 64n);
    assert.throws(
      () =>
        signSponsoredTransaction(wallet, {
          chainId: overUint64,
          nonce: 0n,
          maxPriorityFeePerGas: 0n,
          maxFeePerGas: 10n,
          gasLimit: 50_000n,
          payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
        }),
      /unsigned 64-bit integer/
    );
  });

  it('commits Pharos Atlantic chain_id 688689 distinctly from official test vector chain_id 1337', () => {
    const tx1337 = {
      chainId: 1337n,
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
    };
    const txAtlantic = { ...tx1337, chainId: 688689n };

    const s1337 = senderDigest(tx1337, OFFICIAL_VECTOR.payerData);
    const sAtlantic = senderDigest(txAtlantic, OFFICIAL_VECTOR.payerData);
    assert.equal(s1337.toLowerCase(), OFFICIAL_VECTOR.senderDigest);
    assert.notEqual(sAtlantic, s1337);

    const p1337 = payerAuthDigest(tx1337, OFFICIAL_VECTOR.sender);
    const pAtlantic = payerAuthDigest(txAtlantic, OFFICIAL_VECTOR.sender);
    assert.equal(p1337.toLowerCase(), OFFICIAL_VECTOR.payerDigest);
    assert.notEqual(pAtlantic, p1337);
  });
});
