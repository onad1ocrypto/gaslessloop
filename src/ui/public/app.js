(() => {
  const el = (id) => document.getElementById(id);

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

  let latestPayload = null;
  let activeSlot = 'WARMUP';
  let prevLitSegments = null;
  let lastCurveSignature = '';
  const expandedRows = new Set();

  // Build 24 hardware LED segments once
  const meterRoot = el('segment-meter');
  for (let i = 0; i < 24; i++) {
    const seg = document.createElement('div');
    seg.className = 'meter-seg';
    meterRoot.appendChild(seg);
  }

  async function postJson(url, body = {}) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data?.error?.message || data?.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function renderSparkline(snap) {
    const svg = el('burn-sparkline');
    const tooltip = el('chart-tooltip');
    const maxWei = snap.quotaReferenceMaxWei ? Number(snap.quotaReferenceMaxWei) : 1;

    // Build rich point telemetry array
    const series = [];
    if (snap.history.length > 0 && snap.history[0].quotaBeforeWei !== null) {
      series.push({
        tag: 'T0',
        label: 'Initial budget',
        wei: BigInt(snap.history[0].quotaBeforeWei),
        deltaWei: 0n,
        kind: 'init',
        whoPaid: 'Baseline',
      });
    } else if (snap.quotaRemainingWei !== null) {
      series.push({
        tag: 'T0',
        label: 'Current budget',
        wei: BigInt(snap.quotaRemainingWei),
        deltaWei: 0n,
        kind: 'init',
        whoPaid: 'Baseline',
      });
    }

    snap.history.forEach((h, idx) => {
      if (h.quotaAfterWei !== null) {
        const after = BigInt(h.quotaAfterWei);
        const before = h.quotaBeforeWei !== null ? BigInt(h.quotaBeforeWei) : after;
        const kind = h.status.includes('REVERTED')
          ? 'revert'
          : h.mode.startsWith('fallback')
            ? 'fallback'
            : 'ok';
        series.push({
          tag: `T${idx + 1}`,
          label: h.label,
          wei: after,
          deltaWei: after - before,
          kind,
          whoPaid: h.whoPaid,
        });
      }
    });

    if (snap.quotaRemainingWei !== null) {
      const cur = BigInt(snap.quotaRemainingWei);
      if (series.length === 0 || series[series.length - 1].wei !== cur) {
        const prev = series.length > 0 ? series[series.length - 1].wei : cur;
        series.push({
          tag: cur > prev ? 'REC' : `T${series.length}`,
          label: cur > prev ? 'Quota Replenished' : 'Current State',
          wei: cur,
          deltaWei: cur - prev,
          kind: cur > prev ? 'recover' : 'ok',
          whoPaid: cur > prev ? 'Top-up / New Epoch' : 'Synced',
        });
      }
    }

    if (series.length === 0) {
      svg.innerHTML = '';
      el('spark-delta').textContent = 'NO QUOTA DATA';
      return;
    }

    const first = series[0].wei;
    const last = series[series.length - 1].wei;
    const totalDiff = last - first;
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

    const coords = series.map((pt, idx) => {
      const x =
        series.length === 1
          ? padL + plotW * 0.5
          : padL + (idx / (series.length - 1)) * plotW;
      const y = yOf(Number(pt.wei));
      return { ...pt, x, y };
    });

    const degThresholdVal = 0.25 * maxWei;
    const degY = yOf(degThresholdVal);
    const degHeight = Math.max(0, padT + plotH - degY);

    const sig = series.map((s) => `${s.tag}:${s.wei.toString()}`).join('|');
    const shouldAnimateDraw = sig !== lastCurveSignature;
    lastCurveSignature = sig;

    const linePts =
      coords.length === 1
        ? `${padL},${coords[0].y.toFixed(1)} ${padL + plotW},${coords[0].y.toFixed(1)}`
        : coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');

    const areaPts =
      coords.length === 1
        ? `${padL},${padT + plotH} ${padL},${coords[0].y.toFixed(1)} ${padL + plotW},${coords[0].y.toFixed(1)} ${padL + plotW},${padT + plotH}`
        : `${coords[0].x.toFixed(1)},${padT + plotH} ${linePts} ${coords[coords.length - 1].x.toFixed(1)},${padT + plotH}`;

    // Horizontal Y grid ticks (100%, 50%, 25%, 0%)
    const yTicks = [1, 0.5, 0.25, 0].map((frac) => {
      const v = scaleMax * frac;
      const y = yOf(v);
      const lbl = (v / 1e18).toFixed(4);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"
              stroke="${frac === 0.25 ? '#e69d2c' : '#2a303a'}"
              stroke-width="${frac === 0.25 ? '1.1' : '0.8'}"
              stroke-dasharray="${frac === 0.25 ? '4 3' : '2 3'}" />
        <text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end"
              fill="${frac === 0.25 ? '#e69d2c' : '#7b8290'}"
              font-family="ui-monospace, monospace" font-size="8.5">${lbl}</text>
      `;
    }).join('');

    // X axis labels
    const xLabels = coords
      .map(
        (c) =>
          `<text x="${c.x.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#8b92a0" font-family="ui-monospace, monospace" font-size="8.5">${c.tag}</text>`
      )
      .join('');

    const dotColor = (kind) =>
      kind === 'revert'
        ? '#e69d2c'
        : kind === 'fallback'
          ? '#6c9bff'
          : kind === 'recover'
            ? '#25b889'
            : '#4be0ae';

    const lastPt = coords[coords.length - 1];
    const dotsHtml = coords
      .map((c, idx) => {
        const isLast = idx === coords.length - 1;
        const fill = isLast ? '#f05a37' : dotColor(c.kind);
        return `
          ${isLast ? `<circle class="osc-beacon-ring" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="4.5" fill="none" stroke="#f05a37" stroke-width="1.4" />` : ''}
          <circle class="osc-dot" data-idx="${idx}" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${isLast ? 4 : 3.2}" fill="${fill}" stroke="#0c0e10" stroke-width="1.2" />
          <circle class="osc-hit" data-idx="${idx}" cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="12" fill="transparent" style="cursor:crosshair" />
        `;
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

      <!-- Degraded danger zone band -->
      <rect x="${padL}" y="${degY.toFixed(1)}" width="${plotW}" height="${degHeight.toFixed(1)}" fill="url(#degHatch)" />
      <text x="${W - padR - 4}" y="${Math.min(padT + plotH - 4, degY + 11).toFixed(1)}" text-anchor="end"
            fill="#f05a37" opacity="0.78" font-family="ui-monospace, monospace" font-size="7.5" font-weight="700">DEGRADED ZONE (UNDER 25%)</text>

      <!-- Grid & axis -->
      ${yTicks}
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#383f4b" stroke-width="1" />
      <line x1="${padL}" y1="${padT + plotH}" x2="${W - padR}" y2="${padT + plotH}" stroke="#383f4b" stroke-width="1" />
      ${xLabels}

      <!-- Live oscilloscope sweep beam -->
      <rect class="osc-scanline" x="-28" y="${padT}" width="28" height="${plotH}" fill="url(#scanGrad)" />

      <!-- Area & animated signal trace -->
      <polygon points="${areaPts}" fill="url(#oscAreaGrad)" />
      <polyline class="${shouldAnimateDraw ? 'osc-path-draw' : ''}" points="${linePts}" fill="none" stroke="#4be0ae" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round" />

      <!-- Interactive crosshair line (hidden until hover) -->
      <line id="osc-crosshair" x1="${lastPt.x.toFixed(1)}" y1="${padT}" x2="${lastPt.x.toFixed(1)}" y2="${padT + plotH}" stroke="#f05a37" stroke-width="1" stroke-dasharray="3 2" opacity="0" />

      <!-- Points -->
      ${dotsHtml}
    `;

    // Wire interactive crosshair & tooltip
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

  function renderSettlementBars(snap) {
    const root = el('settlement-bars');
    const ops = snap.history.slice(-6);
    if (ops.length === 0) {
      root.innerHTML = '<div class="bar-empty mono">DISPATCH A 0x53 TX TO PLOT RESERVE VS ACTUAL SETTLEMENT</div>';
      return;
    }

    const toNum = (prosStr) => (prosStr ? Number(prosStr) : 0);
    const maxVal = Math.max(
      0.0005,
      ...ops.map((o) => Math.max(toNum(o.upfrontReservePros), toNum(o.actualGasFeePros)))
    );

    root.innerHTML = ops
      .map((o, idx) => {
        const resVal = toNum(o.upfrontReservePros);
        const actVal = toNum(o.actualGasFeePros);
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

        const tip = `${o.label}\nReserve: ${resVal.toFixed(6)} PROS\nActual: ${actVal.toFixed(6)} PROS\n${o.whoPaid}`;
        return `
          <div class="bar-col" title="${tip}">
            <div class="bar-stack">
              <div class="bar-rect bar-reserve" style="height:${resH}px"></div>
              <div class="bar-rect ${actClass}" style="height:${actH}px"></div>
            </div>
            <span class="bar-caption mono">T${snap.history.length - ops.length + idx + 1}</span>
          </div>
        `;
      })
      .join('');
  }

  function renderAttributionTotals(snap) {
    let sponsorWei = 0n;
    let senderWei = 0n;
    let count = 0;

    for (const r of snap.history) {
      if (r.forensics?.actualGasFeeWei) {
        count += 1;
        const fee = BigInt(r.forensics.actualGasFeeWei);
        if (r.forensics.senderDeltaWei !== null && r.forensics.senderDeltaWei !== undefined && BigInt(r.forensics.senderDeltaWei) === 0n) {
          sponsorWei += fee;
        } else {
          senderWei += fee;
        }
      }
    }

    el('total-sponsor-paid').textContent = `${fmtWei(sponsorWei)} PROS`;
    el('total-sender-paid').textContent = `${fmtWei(senderWei)} PROS`;
    el('attribution-summary').textContent = `${count} SETTLED TX`;
  }

  function renderContextPreview(payload) {
    const snap = payload.snapshot;
    const obj = {
      selector: '0x1e0cf379 (ISponsor.willPay)',
      chainId: payload.network.chainId,
      sender: snap.sender,
      nonce: snap.activation?.latestNonce ?? '0',
      gasLimit: 'ceil(eth_estimateGas * 1.20) [Slot 4 = gasLimit]',
      maxFeePerGas: '10 gwei (dynamic floor)',
      maxPriorityFeePerGas: '0 gwei',
      calls: [{ to: payload.contracts.referenceApp, value: '0', data: '0xa444f5e9... (run(n))' }],
      payerData: '0x',
    };
    el('context-preview').textContent = JSON.stringify(obj, null, 2);
  }

  function render(payload) {
    latestPayload = payload;
    const snap = payload.snapshot;

    // Mode buttons
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === payload.mode);
    });
    el('slot-bar').hidden = payload.mode !== 'live-dry-run';
    document.querySelectorAll('.slot-btn[data-slot]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.slot === (snap.accountSlot || activeSlot));
    });

    el('mode-badge').textContent =
      payload.mode === 'simulation'
        ? 'SAFE PREVIEW | 0 GAS | SERVER KEYS ONLY'
        : payload.allowLiveBroadcast
          ? 'LIVE ATLANTIC | BROADCAST ENABLED'
          : 'LIVE ATLANTIC | READ-ONLY DRY-RUN (0 GAS)';

    // Telemetry strip
    el('meta-network').textContent = `${payload.network.name.toUpperCase()} (${payload.network.chainId})`;
    el('meta-sender').textContent = shortAddr(snap.sender);
    el('meta-payer').textContent = `${shortAddr(snap.payer)} [${snap.payerKind.toUpperCase()}]`;

    // State stamp & topology
    const stateEl = el('current-state');
    stateEl.textContent = snap.state;
    stateEl.className = `state-stamp state-${snap.state}`;

    const lastT = snap.transitions[snap.transitions.length - 1];
    el('state-reason').textContent = lastT ? lastT.reason : 'Engine synced and awaiting operation.';

    const visitedSet = new Set(snap.transitions.map((t) => t.to));
    visitedSet.add(snap.state);

    document.querySelectorAll('#fsm-flow .fsm-node').forEach((node) => {
      const step = node.dataset.step;
      node.classList.toggle('active', step === snap.state);
      node.classList.toggle('visited', visitedSet.has(step) && step !== snap.state);
    });

    const edgeIndexByState = {
      UNACTIVATED: 0,
      ACTIVE: 1,
      DEGRADED: 2,
      EXHAUSTED: 3,
      FALLBACK_QUEUED: 4,
      FALLBACK_SELF_PAID: 4,
      FALLBACK_ABORTED: 4,
      RECOVERED: 4,
    };
    const activeEdgeIdx = edgeIndexByState[snap.state] ?? -1;
    document.querySelectorAll('#fsm-flow .fsm-edge').forEach((edge) => {
      edge.classList.toggle('edge-live', Number(edge.dataset.edge) === activeEdgeIdx);
    });

    // Caution banner
    const fbNotice = el('fallback-notice');
    const showCaution = snap.state === 'EXHAUSTED' || snap.state.startsWith('FALLBACK_') || snap.queuedCount > 0;
    fbNotice.hidden = !showCaution;
    if (showCaution) {
      el('fallback-title').textContent = `${snap.state}: INTERCEPTED BEFORE SENDER GAS LOSS`;
      el('fallback-desc').textContent =
        lastT?.reason ||
        'Sponsor budget fell below upfront reservation. GaslessLoop engaged fallback so no declined 0x53 transaction burns sender gas.';
      const qPill = el('queued-pill');
      qPill.hidden = snap.queuedCount === 0;
      qPill.textContent = `${snap.queuedCount} QUEUED`;
      el('btn-recover').textContent =
        payload.mode === 'simulation' ? 'REPLENISH QUOTA AND RECOVER' : 'RE-CHECK QUOTA AND RECOVER';
    }

    // Oscilloscope / Quota meter
    el('payer-kind-badge').textContent = snap.payerKind.toUpperCase();
    el('quota-remaining').textContent =
      snap.quotaRemainingWei !== null ? `${fmtWei(snap.quotaRemainingWei)} PROS` : 'UNLIMITED / TARGETED';
    el('quota-sub').textContent =
      snap.quotaReferenceMaxWei !== null
        ? `of ${fmtWei(snap.quotaReferenceMaxWei)} PROS reference cap`
        : 'Per-sender quota not enforced by this sponsor';
    el('sender-balance').textContent =
      snap.senderBalanceWei !== null ? `${fmtWei(snap.senderBalanceWei)} PROS` : 'N/A';

    // Estimate remaining run(1) calls (0.00066 PROS each)
    if (snap.quotaRemainingWei !== null) {
      const unitReserve = 660_000_000_000_000n; // 0.00066 PROS
      const estCalls = BigInt(snap.quotaRemainingWei) / unitReserve;
      el('calls-left').textContent = `${estCalls.toString()} run(1) calls`;
    } else {
      el('calls-left').textContent = 'N/A';
    }

    const pct = snap.quotaPercent !== null ? snap.quotaPercent : 100;
    el('quota-percent').textContent = snap.quotaPercent !== null ? `${pct.toFixed(1)}%` : 'N/A';

    const litSegments = Math.round((pct / 100) * 24);
    const segs = meterRoot.querySelectorAll('.meter-seg');
    segs.forEach((seg, i) => {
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

    renderSparkline(snap);
    renderSettlementBars(snap);
    renderAttributionTotals(snap);
    renderContextPreview(payload);

    // Activation block
    const act = snap.activation;
    const actEl = el('activation-status');
    if (act && act.activated) {
      actEl.textContent = `ACTIVE (NONCE ${act.latestNonce})`;
      actEl.className = 'mono activation-pill is-active';
      el('btn-activate').disabled = true;
    } else {
      actEl.textContent = 'UNACTIVATED (NONCE 0)';
      actEl.className = 'mono activation-pill';
      el('btn-activate').disabled = false;
    }

    // Strategy cards
    document.querySelectorAll('.strat-card').forEach((card) => {
      card.classList.toggle('active', card.dataset.strategy === snap.fallbackStrategy);
    });

    // Forensic Ledger Table
    el('tx-count').textContent = `${snap.history.length} OPERATION${snap.history.length === 1 ? '' : 'S'}`;
    const tbody = el('tx-tbody');
    if (snap.history.length === 0) {
      tbody.innerHTML =
        '<tr class="empty-row"><td colspan="7" class="mono">NO OPERATIONS RECORDED. ACTIVATE SESSION AND DISPATCH A 0x53 CALL ABOVE.</td></tr>';
    } else {
      tbody.innerHTML = [...snap.history]
        .reverse()
        .map((r) => {
          const isExpanded = expandedRows.has(r.id);
          const isSponsorPaid =
            r.whoPaid.startsWith('Payer') || r.mode === 'sponsored-0x53';
          const isSenderPaid =
            r.whoPaid.startsWith('Sender') || r.mode === 'fallback-self-paid-0x02';
          const bearerClass = isSponsorPaid
            ? 'bearer-sponsor'
            : isSenderPaid
              ? 'bearer-sender'
              : 'bearer-neutral';
          const bearerShort = isSponsorPaid
            ? 'SPONSOR PAID (SENDER 0)'
            : isSenderPaid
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
            ? `${r.gasUsed} gas<div class="small-note">@ ${r.effectiveGasPriceGwei || '10'} gwei</div>`
            : `reserve ${r.upfrontReservePros ? Number(r.upfrontReservePros).toFixed(6) : '0.000000'} PROS`;

          const hashCell =
            r.txHash && r.explorerUrl && payload.mode !== 'simulation'
              ? `<a class="mono" href="${r.explorerUrl}" target="_blank" rel="noreferrer">${shortHash(r.txHash)}</a>`
              : r.txHash
                ? `<code title="${r.txHash}">${shortHash(r.txHash)}</code>`
                : 'None';

          const detailHtml = isExpanded
            ? `<tr class="detail-row">
                <td colspan="7">
                  <div class="forensic-cols">
                    <div class="f-box">
                      <h4>LAYER 1: ENVELOPE</h4>
                      <div class="mono">type: ${r.type}, mode: ${r.mode}</div>
                      <div class="mono">upfrontReserve: ${r.upfrontReservePros ?? '0'} PROS</div>
                      <div class="mono">to: ${r.to}</div>
                    </div>
                    <div class="f-box">
                      <h4>LAYER 2: WILLPAY POLICY</h4>
                      <div class="mono">payer: ${r.payer ?? 'none (0x02)'}</div>
                      <div class="mono">quota: ${fmtWei(r.quotaBeforeWei)} to ${fmtWei(r.quotaAfterWei)} PROS</div>
                      <div class="mono">sponsorApproved: ${r.forensics?.sponsorApproved ?? 'preview/none'}</div>
                    </div>
                    <div class="f-box">
                      <h4>LAYER 3: SETTLEMENT</h4>
                      <div class="mono">actualFee: ${r.actualGasFeePros ?? '0'} PROS, senderDelta: ${r.forensics?.senderDeltaPros ?? '0'} PROS</div>
                      <div class="mono">classification: ${r.forensics?.classification ?? r.status}</div>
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
                <div class="small-note mono">${r.actualGasFeePros ? `${Number(r.actualGasFeePros).toFixed(6)} PROS` : r.whoPaid}</div>
              </td>
              <td class="mono">${fmtWei(r.quotaBeforeWei)} to ${fmtWei(r.quotaAfterWei)}</td>
              <td>${hashCell}</td>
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
          render(latestPayload);
        });
      });
    }

    // Audit trail
    const tList = el('transition-list');
    if (snap.transitions.length === 0) {
      tList.innerHTML = '<li class="audit-empty mono">Waiting for state transitions...</li>';
    } else {
      tList.innerHTML = [...snap.transitions]
        .reverse()
        .map(
          (t) => `
          <li>
            <span class="audit-time mono">${t.timestamp.slice(11, 19)}Z</span>
            <span class="audit-edge mono">${t.from} -> ${t.to}</span>
            <span>${t.reason}</span>
            <span class="audit-quota mono">${t.quotaRemainingWei !== null ? `${fmtWei(t.quotaRemainingWei)} PROS` : 'N/A'}</span>
          </li>`
        )
        .join('');
    }
  }

  // Event bindings
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const data = await postJson('/api/mode', {
          mode: btn.dataset.mode,
          accountSlot: activeSlot,
          fallbackStrategy: latestPayload?.snapshot?.fallbackStrategy || 'queue',
        });
        render(data);
      } catch (err) {
        alert(`Mode switch error: ${err.message}`);
      }
    });
  });

  document.querySelectorAll('.slot-btn[data-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      activeSlot = btn.dataset.slot;
      try {
        const data = await postJson('/api/mode', {
          mode: 'live-dry-run',
          accountSlot: activeSlot,
          fallbackStrategy: latestPayload?.snapshot?.fallbackStrategy || 'queue',
        });
        render(data);
      } catch (err) {
        alert(`Account switch error: ${err.message}`);
      }
    });
  });

  document.querySelectorAll('.strat-card').forEach((card) => {
    card.addEventListener('click', async () => {
      const data = await postJson('/api/strategy', { strategy: card.dataset.strategy });
      render(data);
    });
  });

  el('btn-activate').addEventListener('click', async () => {
    await postJson('/api/activate');
  });

  el('btn-run-success').addEventListener('click', async () => {
    await postJson('/api/send', { preset: 'runSuccess' });
  });

  el('btn-run-revert').addEventListener('click', async () => {
    await postJson('/api/send', { preset: 'runRevert' });
  });

  el('btn-recover').addEventListener('click', async () => {
    await postJson('/api/recover');
  });

  el('btn-reset').addEventListener('click', async () => {
    expandedRows.clear();
    const data = await postJson('/api/reset');
    render(data);
  });

  el('btn-theme').addEventListener('click', () => {
    const html = document.documentElement;
    const next = html.getAttribute('data-theme') === 'paper' ? 'carbon' : 'paper';
    html.setAttribute('data-theme', next);
    el('theme-label').textContent = next === 'paper' ? 'CARBON' : 'PAPER';
  });

  // Live SSE stream from GaslessSession
  const ev = new EventSource('/api/events');
  ev.addEventListener('init', (msg) => render(JSON.parse(msg.data)));
  ev.addEventListener('stateChanged', () => fetch('/api/state').then((r) => r.json()).then(render));
  ev.addEventListener('txLifecycle', () => fetch('/api/state').then((r) => r.json()).then(render));

  fetch('/api/state')
    .then((r) => r.json())
    .then(render)
    .catch((err) => console.error('Initial load error:', err));
})();
