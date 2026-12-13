(() => {
  // Static GitHub Pages Interactive Simulator (0 private keys, 0 RPC calls, 0 gas spent).
  // Models the exact GaslessSession state machine and Pharos Atlantic v0.19.0 0x53 fee rules.
  const el = (id) => document.getElementById(id);

  const SENDER = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
  const PAYER = '0xfa219F1493D5ee63cEbC266327E40F0A299D431B';
  const REF_APP = '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983';
  const GAS_PRICE = 10_000_000_000n; // 10 gwei
  const INIT_QUOTA = 2_400_000_000_000_000n; // 0.0024 PROS
  const INIT_BAL = 20_000_000_000_000_000n; // 0.02 PROS

  const shortAddr = (a) => (a && a.length > 14 ? `${a.slice(0, 8)}...${a.slice(-4)}` : a || 'N/A');
  const shortHash = (h) => (h && h.length > 14 ? `${h.slice(0, 12)}...${h.slice(-6)}` : h || 'N/A');
  const fmtWei = (w) => {
    if (w === null || w === undefined) return 'N/A';
    const big = BigInt(w);
    const neg = big < 0n;
    const abs = neg ? -big : big;
    const whole = abs / 10n ** 18n;
    const frac = (abs % 10n ** 18n).toString().padStart(18, '0').slice(0, 6);
    return `${neg ? '-' : ''}${whole}.${frac}`;
  };

  function pseudoHash(seed) {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const base = (h >>> 0).toString(16).padStart(8, '0');
    return `0x${(base + base + base + base + base + base + base + base).slice(0, 64)}`;
  }

  let state;
  let prevLitSegments = null;
  let lastCurveSignature = '';
  const expandedRows = new Set();

  function createInitialState() {
    return {
      fsm: 'UNACTIVATED',
      activated: false,
      nonce: 0n,
      senderBalanceWei: INIT_BAL,
      quotaWei: INIT_QUOTA,
      quotaMaxWei: INIT_QUOTA,
      fallbackStrategy: 'queue',
      queuedOps: [],
      transitions: [],
      history: [],
      opSeq: 0,
    };
  }

  function transition(to, reason) {
    if (state.fsm === to) return;
    state.transitions.push({
      from: state.fsm,
      to,
      reason,
      timestamp: new Date().toISOString(),
      quotaRemainingWei: state.quotaWei,
    });
    state.fsm = to;
  }

  function evaluateHealth(reserveWei) {
    if (!state.activated) {
      transition('UNACTIVATED', 'Account not yet activated on-chain.');
      return;
    }
    const needed = reserveWei ?? 1n;
    if (state.quotaWei === 0n || state.quotaWei < needed) {
      if (state.fsm !== 'EXHAUSTED' && !state.fsm.startsWith('FALLBACK_')) {
        transition(
          'EXHAUSTED',
          `Sponsor quota (${fmtWei(state.quotaWei)} PROS) is below required reserve (${fmtWei(needed)} PROS).`
        );
      }
      return;
    }
    if (state.fsm === 'EXHAUSTED' || state.fsm.startsWith('FALLBACK_')) {
      transition('RECOVERED', `Sponsor quota restored (${fmtWei(state.quotaWei)} PROS).`);
      return;
    }
    const degThresh = state.quotaMaxWei / 4n;
    if (state.quotaWei <= degThresh || (reserveWei && state.quotaWei < reserveWei * 2n)) {
      transition('DEGRADED', `Sponsor quota running low (${fmtWei(state.quotaWei)} PROS remaining).`);
    } else if (state.fsm === 'UNACTIVATED' || state.fsm === 'DEGRADED' || state.fsm === 'RECOVERED') {
      transition('ACTIVE', `Session ready with ${fmtWei(state.quotaWei)} PROS sponsor budget.`);
    }
  }

  function doActivate() {
    if (state.activated) return;
    state.activated = true;
    state.nonce = 1n;
    state.senderBalanceWei -= 21_000n * GAS_PRICE;
    evaluateHealth();
    render();
  }

  function doSend(preset) {
    const isRevert = preset === 'runRevert';
    const label = isRevert ? 'ui-run(0)-revert' : 'ui-run(1)-success';
    const gasLimit = isRevert ? 150_000n : 66_000n;
    const reserveWei = gasLimit * GAS_PRICE;
    const gasUsed = isRevert ? 34_233n : 34_266n;
    const actualFeeWei = gasUsed * GAS_PRICE;
    const opId = `op-${++state.opSeq}`;
    const qBefore = state.quotaWei;

    if (!state.activated) {
      state.history.push({
        id: opId,
        label,
        mode: 'fallback-aborted',
        type: '0x53',
        status: 'NEEDS_ACTIVATION',
        gasUsed: null,
        effectiveGasPriceGwei: '10.0',
        upfrontReservePros: fmtWei(reserveWei),
        actualGasFeePros: null,
        actualGasFeeWei: 0n,
        senderDeltaWei: 0n,
        whoPaid: 'None (blocked in preflight)',
        quotaBeforeWei: qBefore,
        quotaAfterWei: qBefore,
        txHash: null,
        payer: PAYER,
        sponsorApproved: false,
        classification: 'NEEDS_ACTIVATION',
        note: 'Sender account is unactivated (nonce=0). Click Activate Once before sending 0x53.',
      });
      render();
      return;
    }

    // Preflight check catches exhaustion BEFORE broadcast
    if (state.quotaWei < reserveWei) {
      const reason = `ChallengeSponsor.checkPayment declined: InsufficientBudget (reserve=${fmtWei(reserveWei)} PROS, remaining=${fmtWei(state.quotaWei)} PROS).`;
      transition('EXHAUSTED', reason);

      if (state.fallbackStrategy === 'queue') {
        state.queuedOps.push({ id: opId, preset, label });
        transition('FALLBACK_QUEUED', `Quota exhausted; queued "${label}" (${state.queuedOps.length} queued).`);
        state.history.push({
          id: opId,
          label,
          mode: 'fallback-queued',
          type: '0x53',
          status: `QUEUED (#${state.queuedOps.length})`,
          gasUsed: null,
          effectiveGasPriceGwei: '10.0',
          upfrontReservePros: fmtWei(reserveWei),
          actualGasFeePros: null,
          actualGasFeeWei: 0n,
          senderDeltaWei: 0n,
          whoPaid: 'Deferred until sponsor quota recovers',
          quotaBeforeWei: qBefore,
          quotaAfterWei: qBefore,
          txHash: null,
          payer: PAYER,
          sponsorApproved: false,
          classification: `QUEUED (#${state.queuedOps.length})`,
          note: `Fallback=queue: deferred until quota recovery (${reason})`,
        });
      } else if (state.fallbackStrategy === 'self-paid') {
        transition('FALLBACK_SELF_PAID', `Quota exhausted; falling back to self-paid 0x02 tx for "${label}".`);
        state.senderBalanceWei -= actualFeeWei;
        state.nonce += 1n;
        const hash = pseudoHash(`${opId}-${state.nonce}-0x02`);
        state.history.push({
          id: opId,
          label,
          mode: 'fallback-self-paid-0x02',
          type: '0x02',
          status: isRevert ? 'REVERTED (0x0)' : 'SUCCESS (0x1)',
          gasUsed,
          effectiveGasPriceGwei: '10.0',
          upfrontReservePros: fmtWei(reserveWei),
          actualGasFeePros: fmtWei(actualFeeWei),
          actualGasFeeWei,
          senderDeltaWei: -actualFeeWei,
          whoPaid: `Sender (${SENDER})`,
          quotaBeforeWei: qBefore,
          quotaAfterWei: qBefore,
          txHash: hash,
          payer: null,
          sponsorApproved: null,
          classification: 'SELF_PAID_STANDARD_TX',
          note: 'Expected protocol behavior: standard 0x02 fallback tx charges sender directly without touching sponsor quota.',
        });
      } else {
        transition('FALLBACK_ABORTED', `Quota exhausted; strategy=abort stopped "${label}".`);
        state.history.push({
          id: opId,
          label,
          mode: 'fallback-aborted',
          type: '0x53',
          status: 'FALLBACK_ABORTED',
          gasUsed: null,
          effectiveGasPriceGwei: '10.0',
          upfrontReservePros: fmtWei(reserveWei),
          actualGasFeePros: null,
          actualGasFeeWei: 0n,
          senderDeltaWei: 0n,
          whoPaid: 'None (aborted safely before broadcast)',
          quotaBeforeWei: qBefore,
          quotaAfterWei: qBefore,
          txHash: null,
          payer: PAYER,
          sponsorApproved: false,
          classification: 'FALLBACK_ABORTED',
          note: `Fallback=abort: ${reason}`,
        });
      }
      render();
      return;
    }

    // Approved 0x53 execution (even if target reverts, quota IS burned and sponsor pays!)
    state.quotaWei -= reserveWei;
    state.nonce += 1n;
    const hash = pseudoHash(`${opId}-${state.nonce}-0x53`);
    evaluateHealth(reserveWei);

    state.history.push({
      id: opId,
      label,
      mode: 'sponsored-0x53',
      type: '0x53',
      status: isRevert ? 'REVERTED (0x0)' : 'SUCCESS (0x1)',
      gasUsed,
      effectiveGasPriceGwei: '10.0',
      upfrontReservePros: fmtWei(reserveWei),
      actualGasFeePros: fmtWei(actualFeeWei),
      actualGasFeeWei,
      senderDeltaWei: 0n,
      whoPaid: `Payer (${PAYER}) via SponsorRegistry`,
      quotaBeforeWei: qBefore,
      quotaAfterWei: state.quotaWei,
      txHash: hash,
      payer: PAYER,
      sponsorApproved: true,
      classification: isRevert ? 'SPONSORED_EXECUTION_REVERTED' : 'SPONSORED_EXECUTION_SUCCESS',
      note: isRevert
        ? 'Expected protocol behavior: willPay committed before target call, so target revert still burns quota and charges payer (sender delta = 0).'
        : 'Expected protocol behavior: sender paid 0 PROS; payer settled gasUsed * effectiveGasPrice.',
    });

    render();
  }

  function doRecover() {
    state.quotaWei = INIT_QUOTA;
    evaluateHealth();
    const pending = state.queuedOps.splice(0, state.queuedOps.length);
    for (const item of pending) {
      doSend(item.preset);
    }
    render();
  }

  // Build 24 LED segments
  const meterRoot = el('segment-meter');
  for (let i = 0; i < 24; i++) {
    const seg = document.createElement('div');
    seg.className = 'meter-seg';
    meterRoot.appendChild(seg);
  }

  function renderSparkline() {
    const svg = el('burn-sparkline');
    const tooltip = el('chart-tooltip');
    const maxWei = Number(state.quotaMaxWei);

    const series = [];
    if (state.history.length > 0) {
      series.push({
        tag: 'T0',
        label: 'Initial budget',
        wei: state.history[0].quotaBeforeWei,
        deltaWei: 0n,
        kind: 'init',
        whoPaid: 'Baseline',
      });
    } else {
      series.push({
        tag: 'T0',
        label: 'Initial budget',
        wei: state.quotaWei,
        deltaWei: 0n,
        kind: 'init',
        whoPaid: 'Baseline',
      });
    }

    state.history.forEach((h, idx) => {
      const kind = h.status.includes('REVERTED')
        ? 'revert'
        : h.mode.startsWith('fallback')
          ? 'fallback'
          : 'ok';
      series.push({
        tag: `T${idx + 1}`,
        label: h.label,
        wei: h.quotaAfterWei,
        deltaWei: h.quotaAfterWei - h.quotaBeforeWei,
        kind,
        whoPaid: h.whoPaid,
      });
    });

    if (series[series.length - 1].wei !== state.quotaWei) {
      const prev = series[series.length - 1].wei;
      series.push({
        tag: state.quotaWei > prev ? 'REC' : `T${series.length}`,
        label: state.quotaWei > prev ? 'Quota Replenished' : 'Current',
        wei: state.quotaWei,
        deltaWei: state.quotaWei - prev,
        kind: 'recover',
        whoPaid: 'Top-up / New Epoch',
      });
    }

    const totalDiff = series[series.length - 1].wei - series[0].wei;
    el('spark-delta').textContent = `NET ${totalDiff >= 0n ? '+' : ''}${fmtWei(totalDiff)} PROS`;

    const W = 420;
    const H = 132;
    const padL = 52;
    const padR = 16;
    const padT = 14;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const scaleMax = Math.max(maxWei, ...series.map((p) => Number(p.wei)), 1);
    const yOf = (val) => padT + plotH - (val / scaleMax) * plotH;

    const coords = series.map((pt, idx) => ({
      ...pt,
      x: series.length === 1 ? padL + plotW * 0.5 : padL + (idx / (series.length - 1)) * plotW,
      y: yOf(Number(pt.wei)),
    }));

    const degY = yOf(0.25 * maxWei);
    const degHeight = Math.max(0, padT + plotH - degY);
    const sig = series.map((s) => `${s.tag}:${s.wei.toString()}`).join('|');
    const shouldAnimate = sig !== lastCurveSignature;
    lastCurveSignature = sig;

    const linePts =
      coords.length === 1
        ? `${padL},${coords[0].y.toFixed(1)} ${padL + plotW},${coords[0].y.toFixed(1)}`
        : coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
    const areaPts =
      coords.length === 1
        ? `${padL},${padT + plotH} ${padL},${coords[0].y.toFixed(1)} ${padL + plotW},${coords[0].y.toFixed(1)} ${padL + plotW},${padT + plotH}`
        : `${coords[0].x.toFixed(1)},${padT + plotH} ${linePts} ${coords[coords.length - 1].x.toFixed(1)},${padT + plotH}`;

    const yTicks = [1, 0.5, 0.25, 0]
      .map((frac) => {
        const v = scaleMax * frac;
        const y = yOf(v);
        return `
          <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"
                stroke="${frac === 0.25 ? '#e69d2c' : '#2a303a'}"
                stroke-width="${frac === 0.25 ? '1.1' : '0.8'}"
                stroke-dasharray="${frac === 0.25 ? '4 3' : '2 3'}" />
          <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end"
                fill="${frac === 0.25 ? '#e69d2c' : '#7b8290'}"
                font-family="ui-monospace, monospace" font-size="8.5">${(v / 1e18).toFixed(4)}</text>`;
      })
      .join('');

    const xLabels = coords
      .map(
        (c) =>
          `<text x="${c.x.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#8b92a0" font-family="ui-monospace, monospace" font-size="8.5">${c.tag}</text>`
      )
      .join('');

    const dotColor = (kind) =>
      kind === 'revert' ? '#e69d2c' : kind === 'fallback' ? '#6c9bff' : '#4be0ae';

    const lastPt = coords[coords.length - 1];
    const dotsHtml = coords
      .map((c, idx) => {
        const isLast = idx === coords.length - 1;
        return `
          ${isLast ? `<circle class="osc-beacon-ring" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4.5" fill="none" stroke="#f05a37" stroke-width="1.4" />` : ''}
          <circle class="osc-dot" data-idx="${idx}" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${isLast ? 4 : 3.2}" fill="${isLast ? '#f05a37' : dotColor(c.kind)}" stroke="#0c0e10" stroke-width="1.2" />
          <circle class="osc-hit" data-idx="${idx}" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="12" fill="transparent" style="cursor:crosshair" />`;
      })
      .join('');

    svg.innerHTML = `
      <defs>
        <pattern id="degHatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="#f05a37" stroke-width="1" opacity="0.22" />
        </pattern>
        <linearGradient id="oscAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#25b889" stop-opacity="0.34" />
          <stop offset="100%" stop-color="#25b889" stop-opacity="0.02" />
        </linearGradient>
        <linearGradient id="scanGrad" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#4be0ae" stop-opacity="0" />
          <stop offset="70%" stop-color="#4be0ae" stop-opacity="0.16" />
          <stop offset="100%" stop-color="#4be0ae" stop-opacity="0.55" />
        </linearGradient>
      </defs>
      <rect x="${padL}" y="${degY.toFixed(1)}" width="${plotW}" height="${degHeight.toFixed(1)}" fill="url(#degHatch)" />
      <text x="${W - padR - 4}" y="${Math.min(padT + plotH - 4, degY + 11).toFixed(1)}" text-anchor="end"
            fill="#f05a37" opacity="0.78" font-family="ui-monospace, monospace" font-size="7.5" font-weight="700">DEGRADED ZONE (UNDER 25%)</text>
      ${yTicks}
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#383f4b" stroke-width="1" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#383f4b" stroke-width="1" />
      ${xLabels}
      <rect class="osc-scanline" x="-28" y="${padT}" width="28" height="${plotH}" fill="url(#scanGrad)" />
      <polygon points="${areaPts}" fill="url(#oscAreaGrad)" />
      <polyline class="${shouldAnimate ? 'osc-path-draw' : ''}" points="${linePts}" fill="none" stroke="#4be0ae" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round" />
      <line id="osc-crosshair" x1="${lastPt.x.toFixed(1)}" y1="${padT}" x2="${lastPt.x.toFixed(1)}" y2="${padT + plotH}" stroke="#f05a37" stroke-width="1" stroke-dasharray="3 2" opacity="0" />
      ${dotsHtml}
    `;

    const crosshair = svg.querySelector('#osc-crosshair');
    svg.querySelectorAll('.osc-hit').forEach((hit) => {
      hit.addEventListener('mouseenter', () => {
        const pt = coords[Number(hit.dataset.idx)];
        if (!pt) return;
        if (crosshair) {
          crosshair.setAttribute('x1', pt.x.toFixed(1));
          crosshair.setAttribute('x2', pt.x.toFixed(1));
          crosshair.setAttribute('opacity', '0.9');
        }
        const compactBearer = String(pt.whoPaid || '').replace(/0x[0-9a-fA-F]{40}/g, (m) => shortAddr(m));
        tooltip.hidden = false;
        tooltip.innerHTML = `
          <div><strong>${pt.tag}: ${pt.label}</strong></div>
          <div>Quota: ${fmtWei(pt.wei)} PROS</div>
          <div>Change: ${pt.deltaWei >= 0n ? '+' : ''}${fmtWei(pt.deltaWei)} PROS</div>
          <div>${compactBearer}</div>
        `;
      });
    });

    svg.onmouseleave = () => {
      if (crosshair) crosshair.setAttribute('opacity', '0');
      tooltip.hidden = true;
    };
  }

  function renderSettlementBars() {
    const root = el('settlement-bars');
    const ops = state.history.slice(-6);
    if (ops.length === 0) {
      root.innerHTML = '<div class="bar-empty mono">DISPATCH A 0x53 TX TO PLOT RESERVE VS ACTUAL SETTLEMENT</div>';
      return;
    }
    const maxVal = Math.max(
      0.0005,
      ...ops.map((o) => Math.max(Number(o.upfrontReservePros || 0), Number(o.actualGasFeePros || 0)))
    );
    root.innerHTML = ops
      .map((o, idx) => {
        const resVal = Number(o.upfrontReservePros || 0);
        const actVal = Number(o.actualGasFeePros || 0);
        const resH = Math.max(4, Math.round((resVal / maxVal) * 50));
        const actH = actVal > 0 ? Math.max(4, Math.round((actVal / maxVal) * 50)) : 3;
        const actClass =
          actVal === 0
            ? 'bar-actual-zero'
            : o.status.includes('REVERTED')
              ? 'bar-actual-revert'
              : o.whoPaid.startsWith('Sender')
                ? 'bar-actual-sender'
                : 'bar-actual-ok';
        return `
          <div class="bar-col" title="${o.label} | Reserve ${resVal.toFixed(6)} PROS | Actual ${actVal.toFixed(6)} PROS">
            <div class="bar-stack">
              <div class="bar-rect bar-reserve" style="height:${resH}px"></div>
              <div class="bar-rect ${actClass}" style="height:${actH}px"></div>
            </div>
            <span class="bar-caption mono">T${state.history.length - ops.length + idx + 1}</span>
          </div>`;
      })
      .join('');
  }

  function render() {
    const stateEl = el('current-state');
    stateEl.textContent = state.fsm;
    stateEl.className = `state-stamp state-${state.fsm}`;

    const lastT = state.transitions[state.transitions.length - 1];
    el('state-reason').textContent = lastT ? lastT.reason : 'Click Activate Once to start the simulated 0x53 session.';

    const visitedSet = new Set(state.transitions.map((t) => t.to));
    visitedSet.add(state.fsm);
    document.querySelectorAll('#fsm-flow .fsm-node').forEach((node) => {
      const step = node.dataset.step;
      node.classList.toggle('active', step === state.fsm);
      node.classList.toggle('visited', visitedSet.has(step) && step !== state.fsm);
    });

    const edgeIdxMap = { UNACTIVATED: 0, ACTIVE: 1, DEGRADED: 2, EXHAUSTED: 3, FALLBACK_QUEUED: 4, FALLBACK_SELF_PAID: 4, FALLBACK_ABORTED: 4, RECOVERED: 4 };
    document.querySelectorAll('#fsm-flow .fsm-edge').forEach((edge) => {
      edge.classList.toggle('edge-live', Number(edge.dataset.edge) === edgeIdxMap[state.fsm]);
    });

    const showCaution = state.fsm === 'EXHAUSTED' || state.fsm.startsWith('FALLBACK_') || state.queuedOps.length > 0;
    el('fallback-notice').hidden = !showCaution;
    if (showCaution) {
      el('fallback-title').textContent = `${state.fsm}: INTERCEPTED BEFORE SENDER GAS LOSS`;
      el('fallback-desc').textContent = lastT?.reason || 'Sponsor budget fell below upfront reservation.';
      el('queued-pill').hidden = state.queuedOps.length === 0;
      el('queued-pill').textContent = `${state.queuedOps.length} QUEUED`;
    }

    el('quota-remaining').textContent = `${fmtWei(state.quotaWei)} PROS`;
    el('quota-sub').textContent = `of ${fmtWei(state.quotaMaxWei)} PROS reference cap`;
    el('sender-balance').textContent = `${fmtWei(state.senderBalanceWei)} PROS`;
    el('calls-left').textContent = `${(state.quotaWei / 660_000_000_000_000n).toString()} run(1) calls`;

    const pct = Number((state.quotaWei * 10_000n) / state.quotaMaxWei) / 100;
    el('quota-percent').textContent = `${pct.toFixed(1)}%`;

    const litSegments = Math.round((pct / 100) * 24);
    meterRoot.querySelectorAll('.meter-seg').forEach((seg, i) => {
      seg.className = 'meter-seg';
      if (i < litSegments) {
        if (pct <= 12) seg.classList.add('on-crit');
        else if (pct <= 25) seg.classList.add('on-warn');
        else seg.classList.add('on-ok');
      } else if (prevLitSegments !== null && i < prevLitSegments) {
        seg.classList.add('peak-flash');
      }
    });
    prevLitSegments = litSegments;

    const actEl = el('activation-status');
    if (state.activated) {
      actEl.textContent = `ACTIVE (NONCE ${state.nonce})`;
      actEl.className = 'mono activation-pill is-active';
      el('btn-activate').disabled = true;
    } else {
      actEl.textContent = 'UNACTIVATED (NONCE 0)';
      actEl.className = 'mono activation-pill';
      el('btn-activate').disabled = false;
    }

    document.querySelectorAll('.strat-card').forEach((card) => {
      card.classList.toggle('active', card.dataset.strategy === state.fallbackStrategy);
    });

    // Attribution totals
    let sponsorWei = 0n;
    let senderWei = 0n;
    let settledCount = 0;
    for (const r of state.history) {
      if (r.actualGasFeeWei > 0n) {
        settledCount += 1;
        if (r.senderDeltaWei === 0n) sponsorWei += r.actualGasFeeWei;
        else senderWei += r.actualGasFeeWei;
      }
    }
    el('total-sponsor-paid').textContent = `${fmtWei(sponsorWei)} PROS`;
    el('total-sender-paid').textContent = `${fmtWei(senderWei)} PROS`;
    el('attribution-summary').textContent = `${settledCount} SETTLED TX`;

    renderSparkline();
    renderSettlementBars();

    // Ledger table
    el('tx-count').textContent = `${state.history.length} OPERATION${state.history.length === 1 ? '' : 'S'}`;
    const tbody = el('tx-tbody');
    if (state.history.length === 0) {
      tbody.innerHTML =
        '<tr class="empty-row"><td colspan="7" class="mono">NO OPERATIONS RECORDED. ACTIVATE SESSION AND DISPATCH A 0x53 CALL ABOVE.</td></tr>';
    } else {
      tbody.innerHTML = [...state.history]
        .reverse()
        .map((r) => {
          const isExpanded = expandedRows.has(r.id);
          const isSponsor = r.mode === 'sponsored-0x53';
          const isSender = r.mode === 'fallback-self-paid-0x02';
          const bearerClass = isSponsor ? 'bearer-sponsor' : isSender ? 'bearer-sender' : 'bearer-neutral';
          const bearerShort = isSponsor
            ? 'SPONSOR PAID (SENDER 0)'
            : isSender
              ? 'SENDER PAID'
              : r.mode === 'fallback-queued'
                ? 'DEFERRED IN QUEUE'
                : 'PREFLIGHT BLOCKED';
          const statusClass = r.status.includes('SUCCESS')
            ? 'receipt-ok'
            : r.status.includes('REVERTED')
              ? 'receipt-revert'
              : 'receipt-fail';
          const gasCell = r.gasUsed
            ? `${r.gasUsed} gas<div class="small-note">@ ${r.effectiveGasPriceGwei} gwei</div>`
            : `reserve ${r.upfrontReservePros} PROS`;

          const detailHtml = isExpanded
            ? `<tr class="detail-row">
                <td colspan="7">
                  <div class="forensic-cols">
                    <div class="f-box">
                      <h4>LAYER 1: ENVELOPE</h4>
                      <div class="mono">type: ${r.type}, mode: ${r.mode}</div>
                      <div class="mono">upfrontReserve: ${r.upfrontReservePros} PROS</div>
                      <div class="mono">to: ${REF_APP}</div>
                    </div>
                    <div class="f-box">
                      <h4>LAYER 2: WILLPAY POLICY</h4>
                      <div class="mono">payer: ${r.payer ?? 'none (0x02)'}</div>
                      <div class="mono">quota: ${fmtWei(r.quotaBeforeWei)} to ${fmtWei(r.quotaAfterWei)} PROS</div>
                      <div class="mono">sponsorApproved: ${String(r.sponsorApproved)}</div>
                    </div>
                    <div class="f-box">
                      <h4>LAYER 3: SETTLEMENT</h4>
                      <div class="mono">actualFee: ${r.actualGasFeePros ?? '0'} PROS, senderDelta: ${fmtWei(r.senderDeltaWei)} PROS</div>
                      <div class="mono">classification: ${r.classification}</div>
                      <div>${r.note}</div>
                    </div>
                  </div>
                </td>
              </tr>`
            : '';

          return `
            <tr class="tx-row" data-op-id="${r.id}">
              <td><strong>${r.label}</strong><div class="small-note mono">${r.mode}</div></td>
              <td class="mono">${r.type}</td>
              <td class="receipt-pill ${statusClass}">${r.status}</td>
              <td class="mono">${gasCell}</td>
              <td>
                <span class="bearer-pill ${bearerClass}">${bearerShort}</span>
                <div class="small-note mono">${r.actualGasFeePros ? `${r.actualGasFeePros} PROS` : r.whoPaid}</div>
              </td>
              <td class="mono">${fmtWei(r.quotaBeforeWei)} to ${fmtWei(r.quotaAfterWei)}</td>
              <td class="mono">${r.txHash ? shortHash(r.txHash) : 'None'}</td>
            </tr>
            ${detailHtml}
          `;
        })
        .join('');

      tbody.querySelectorAll('tr.tx-row').forEach((row) => {
        row.addEventListener('click', () => {
          const id = row.dataset.opId;
          if (expandedRows.has(id)) expandedRows.delete(id);
          else expandedRows.add(id);
          render();
        });
      });
    }

    const tList = el('transition-list');
    if (state.transitions.length === 0) {
      tList.innerHTML = '<li class="audit-empty mono">Waiting for state transitions...</li>';
    } else {
      tList.innerHTML = [...state.transitions]
        .reverse()
        .map(
          (t) => `
          <li>
            <span class="audit-time mono">${t.timestamp.slice(11, 19)}Z</span>
            <span class="audit-edge mono">${t.from} -> ${t.to}</span>
            <span>${t.reason}</span>
            <span class="audit-quota mono">${fmtWei(t.quotaRemainingWei)} PROS</span>
          </li>`
        )
        .join('');
    }
  }

  // Bindings
  el('btn-activate').addEventListener('click', doActivate);
  el('btn-run-success').addEventListener('click', () => doSend('runSuccess'));
  el('btn-run-revert').addEventListener('click', () => doSend('runRevert'));
  el('btn-recover').addEventListener('click', doRecover);
  el('btn-reset').addEventListener('click', () => {
    expandedRows.clear();
    prevLitSegments = null;
    lastCurveSignature = '';
    state = createInitialState();
    render();
  });
  document.querySelectorAll('.strat-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.fallbackStrategy = card.dataset.strategy;
      render();
    });
  });
  el('btn-theme').addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.getAttribute('data-theme') === 'paper' ? 'carbon' : 'paper';
    html.setAttribute('data-theme', next);
    el('theme-label').textContent = next === 'paper' ? 'CARBON' : 'PAPER';
  });

  state = createInitialState();
  render();
})();
