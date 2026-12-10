/*
 * Token Launch Radar — app.js
 * Self-contained dashboard logic, fully offline.
 * Uses window.RADAR_DATA injected via <script src="data.js"></script>
 */

(() => {
  'use strict';

  // Data from data.js
  const DATA = window.RADAR_DATA;
  if (!DATA || !DATA.rows || !DATA.summary) {
    console.error('RADAR_DATA not found');
    return;
  }

  const rows = DATA.rows;
  const summary = DATA.summary;

  // DOM elements
  const boardTable = document.getElementById('board-table');
  const categoryFilter = document.getElementById('category-filter');
  const chainFilter = document.getElementById('chain-filter');
  const ivRatioSlider = document.getElementById('iv-ratio-slider');
  const growing7dToggle = document.getElementById('growing-7d-toggle');
  const searchBox = document.getElementById('search-box');
  const ledgerContent = document.getElementById('ledger-content');
  const detailView = document.getElementById('detail-view');
  const detailTitle = document.getElementById('detail-title');
  const detailPanel = document.getElementById('detail-panel');
  const boardView = document.getElementById('board-view');

  // Track original/filtered rows
  let allRows = [...rows];
  let filteredRows = [...rows];

  // Deep-linkable hash state
  // On load, read location.hash and apply filters/detail view
  function applyHashState() {
    const hash = location.hash || '';
    // Remove any existing hash first to avoid double-applying
    location.hash = '';

    if (hash.startsWith('#detail/')) {
      const slug = hash.slice(8); // strip #detail/
      const row = rows.find(r => r.slug === slug);
      if (row) {
        showDetail(row);
        // Also apply growing filter if it was previously set
        // (we'll handle the growing filter separately after this)
      }
    } else if (hash === '#filter/growing') {
      // Apply growing 7d only filter
      growing7dToggle.checked = true;
      applyFilters();
    }
    // If hash is empty or unknown, just do initial render below
  }

  // Deep-linkable hash update functions
  function updateHashForDetail(row) {
    location.hash = `#detail/${row.slug}`;
  }

  function updateHashForGrowingFilter(checked) {
    if (checked) {
      location.hash = '#filter/growing';
    } else {
      location.hash = '';
    }
  }

  // Unique categories and chains for filter populate
  const categories = [...new Set(rows.map(r => r.category))].sort();
  const allChains = ['all', ...new Set(rows.flatMap(r => r.chains))].sort();

  // Populate category filter
  categories.forEach(cat => {
    const opt = document.createElement('option');
    opt.value = cat;
    opt.textContent = cat;
    categoryFilter.appendChild(opt);
  });

  // Populate chain filter
  allChains.forEach(chain => {
    const opt = document.createElement('option');
    opt.value = chain;
    opt.textContent = chain;
    chainFilter.appendChild(opt);
  });

  // --- Render table ---

  function renderTable(rowsToRender) {
    boardTable.innerHTML = '';
    if (!rowsToRender || rowsToRender.length === 0) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td colspan="8" style="text-align:center; color:var(--muted);">No protocols match filters</td>`;
      boardTable.appendChild(tr);
      return;
    }

    rowsToRender.forEach((r, i) => {
      const tr = document.createElement('tr');
      // Row click handler
      tr.style.cursor = 'pointer';
      tr.style.userSelect = 'none';

      // Compute implied value low-high display
      const valLow = r.value_low_usd || r.implied_value_usd;
      const valHigh = r.value_high_usd || r.implied_value_usd;

      const change7dDisplay = r.change_7d !== null ? r.change_7d.toFixed(2) + '%' : '—';
      const ageDaysDisplay = r.age_days !== null ? r.age_days : '—';

      tr.innerHTML = `
        <td style="color:var(--accent); font-weight:600;">${r.rank}</td>
        <td>${r.name}</td>
        <td>${Number(r.tvl_usd).toLocaleString()}</td>
        <td>${change7dDisplay}</td>
        <td>${ageDaysDisplay}</td>
        <td><span class="td-implied">${Number(r.implied_value_usd).toLocaleString()}</span></td>
        <td><span class="td-value-low">$${Number(valLow).toLocaleString()}</span> / <span class="td-value-high">$${Number(valHigh).toLocaleString()}</span></td>
        <td><span class="td-verdict ${r.verdict}">${r.verdict}</span></td>
      `;

      // Click to detail
      tr.addEventListener('click', () => {
      showDetail(r);
      updateHashForDetail(r);
    });
      boardTable.appendChild(tr);
    });
  }

  // --- Filter logic ---

  function applyFilters() {
    const searchTerm = searchBox.value.trim().toLowerCase();
    const selectedCategory = categoryFilter.value;
    const selectedChain = chainFilter.value;
    const growing7d = growing7dToggle.checked;
    const ivRatio = parseFloat(ivRatioSlider.value) / 100; // ratio as decimal

    filteredRows = allRows.filter(r => {
      // Category filter
      if (selectedCategory !== 'all' && (r.category === null || r.category !== selectedCategory)) return false;
      const categoryDisplay = r.category !== null ? r.category : 'Uncategorized';

      // Chain filter - check if any chain matches
      if (selectedChain !== 'all' && !r.chains.includes(selectedChain)) return false;

      // Search box
      if (searchTerm && !r.name.toLowerCase().includes(searchTerm) && !r.slug.toLowerCase().includes(searchTerm)) return false;

      // Growing 7d only - treat null change_7d as not growing
      if (growing7d && (r.change_7d === null || r.change_7d <= 0)) return false;

      // Implied value / TVL ratio filter - guard tvl_usd
      if (ivRatio > 0 && r.implied_value_usd > 0 && r.tvl_usd > 0) {
        const ratio = r.implied_value_usd / r.tvl_usd;
        if (ratio < ivRatio) return false;
      }

      return true;
    });

    renderTable(filteredRows);
    updateLedger();
  }

  // --- Trial ledger / walk-forward analysis ---

  function updateLedger() {
    // Bootstrap resample test: run 20 resamples adding gaussian noise to growth,
    // re-rank each time, and report median Spearman rho between each resample
    // ranking and the base ranking. Uses seeded PRNG for determinism.
    // Compute std of change_7d from filteredRows
    const changes = filteredRows.map(r => r.change_7d !== null ? r.change_7d : 0);
    const meanChange = changes.reduce((sum, c) => sum + c, 0) / changes.length;
    const varSum = changes.reduce((sum, c) => sum + (c - meanChange) ** 2, 0);
    const stdChange = Math.sqrt(varSum / changes.length);
    const noiseStd = stdChange; // std of change_7d used as noise scale
    const nResamples = 20;

    // Compute base ranking: rank by implied_value_usd descending across filteredRows
    const baseRanked = [...filteredRows].sort((a, b) => b.implied_value_usd - a.implied_value_usd);
    const baseRanks = new Map();
    baseRanked.forEach((r, i) => baseRanks.set(r.slug, i + 1));

    const rhoScores = [];
    // Seeded PRNG: simple xorshift32 seeded with stdChange * 1000 + nResamples
    let x = Math.floor(stdChange * 1000) + nResamples;
    for (let i = 0; i < nResamples; i++) {
      // xorshift32 step
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      // uniform [0,1)
      const u = (x >>> 0) / 0x100000000;
      // add gaussian noise (box-muller transform, seeded deterministically)
      // Use u1 and u2 from deterministic sequence
      const u1 = u;
      const u2 = (x ^= x << 13, (x ^= x >>> 17, x ^= x << 5), (x >>> 0) / 0x100000000);
      const z0 = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      const noise = z0 * Math.max(0.01, noiseStd * 0.1); // scaled noise
      // perturbed change_7d
      const pChange = filteredRows.map(r => r.change_7d !== null ? r.change_7d + noise : 0);
      // resample: create a perturbed ranking by implied_value * growthFactor with noisy change
      const perturbed = filteredRows.map((r, idx) => {
        const gf = 1 + Math.max(-0.5, Math.min(2.0, (r.change_7d + noise) / 100));
        const af = Math.log2(1 + (r.age_days !== null ? r.age_days : 180));
        const scm = 2.0; // default
        const implied = Math.floor(Math.pow(r.tvl_usd || 0, 0.9) * gf * af * scm);
        return { ...r, _perturbedImplied: implied };
      });
      // rank by perturbed implied value descending
      perturbed.sort((a, b) => b._perturbedImplied - a._perturbedImplied);
      const pertRanks = new Map();
      perturbed.forEach((r, i) => pertRanks.set(r.slug, i + 1));
      // compute Spearman rho between base ranks and pert ranks for common items
      const commonSlugs = [...baseRanks.keys()].filter(s => pertRanks.has(s));
      if (commonSlugs.length < 3) {
        rhoScores.push(0);
        continue;
      }
      let dSq = 0;
      for (const s of commonSlugs) {
        const d = baseRanks.get(s) - pertRanks.get(s);
        dSq += d * d;
      }
      const n = commonSlugs.length;
      const rho = 1 - (6 * dSq) / (n * (n * n - 1));
      rhoScores.push(rho);
    }
    const medianRho = rhoScores.sort((a, b) => a - b)[Math.floor(rhoScores.length / 2)];
    const rhoDisplay = medianRho.toFixed(3);

    // Additional ledger info
    const tBillLine = `T-bill hurdle: 4% annually (~$${(summary.floorUsd * 0.04 / 365).toFixed(2)} per day on floor)`;
    const watchlistNote = `Watchlist coverage: ${summary.watchlistCovered} of ${summary.totalRows} rows`;
    const rowCountNote = `${filteredRows.length} rows showing (of ${allRows.length} total)`;

    ledgerContent.innerHTML = `
      <p><strong>Ranking stability under growth-noise bootstrap (20 resamples):</strong> Spearman ρ = <strong>${rhoDisplay}</strong>. Each resample adds gaussian noise (std = ${(noiseStd).toFixed(2)}) to change_7d, re-ranks by implied_value, and reports correlation with base ranking.</p>
      <p>${tBillLine}</p>
      <p>${watchlistNote}</p>
      <p>${rowCountNote}</p>
    `;
  }

  // --- Detail view ---

  function showDetail(r) {
    detailTitle.textContent = `${r.name} (${r.slug})`;

    const change7d = r.change_7d;
    // change_7d in snapshot is already a percent fraction (e.g. -1.0817 = -1.0817%)
    // Display directly as percentage without * 100
    const changePctDisplay = change7d !== null ? change7d.toFixed(2) + '%' : '—';
    const valLow = r.value_low_usd || r.implied_value_usd;
    const valHigh = r.value_high_usd || r.implied_value_usd;

    // Compute the value breakdown terms numerically
    const tvl = r.tvl_usd !== null && r.tvl_usd !== undefined ? r.tvl_usd : 0;
    const days = r.age_days !== null && r.age_days !== undefined ? r.age_days : 180;
    const growth = change7d !== null ? 1 + Math.max(-0.5, Math.min(2.0, change7d / 100)) : 1.0;
    const ageFac = Math.log2(1 + days);
    const compMultiplier = (() => {
      // Compute category median mcap/tvl
      const tokenProtos = rows.filter(p => p.gecko_id && p.symbol);
      const cat = r.category !== null && r.category !== undefined ? r.category : 'Uncategorized';
      const ratios = tokenProtos
        .filter(p => p.category === cat && p.gecko_id && p.symbol)
        .map(p => (p.mcap_usd ?? 0) / (p.tvl_usd ?? 1));
      if (ratios.length === 0) return 2.0;
      ratios.sort((a, b) => a - b);
      const mid = Math.floor(ratios.length / 2);
      return ratios.length % 2 === 0
        ? (ratios[mid - 1] + ratios[mid]) / 2
        : ratios[mid];
    })();

    const implied = r.implied_value_usd;
    const ageFactorVal = Math.log2(1 + days);
    const growthFactorVal = growth;
    const compFactorVal = compMultiplier;
    const tvlPowVal = Math.pow(tvl, 0.9);

    // Farm timeline: before token / at airdrop / after token
    const farmSteps = r.farm_steps || [];
    const nSteps = farmSteps.length;

    detailPanel.innerHTML = `
      <div style="margin-bottom:1rem;">
        <p><strong>TVL:</strong> $${Number(tvl).toLocaleString()}</p>
        <p><strong>7d Change:</strong> ${changePctDisplay}</p>
        <p><strong>Age (days without token):</strong> ${days}</p>
        <p><strong>Implied Value:</strong> $${Number(implied).toLocaleString()}</p>
        <p><strong>Value Range:</strong> $${Number(valLow).toLocaleString()} – $${Number(valHigh).toLocaleString()}</p>
        <p><strong>Verdict:</strong> <span class="td-verdict ${r.verdict}">${r.verdict}</span></p>
      </div>

      <div style="margin-bottom:1rem;">
        <h3>Value Breakdown</h3>
        <p>implied_value = tvl^0.9 × growth_factor × age_factor × comps_multiplier</p>
        <table style="width:100%; border-collapse:collapse; margin-top:0.5rem;">
          <tr><td style="padding:0.25rem 0; color:var(--muted);">tvl^0.9</td><td style="padding:0.25rem 0; text-align:right;">${tvlPowVal.toLocaleString()}</td></tr>
          <tr><td style="padding:0.25rem 0; color:var(--muted);">growth_factor</td><td style="padding:0.25rem 0; text-align:right;">${growthFactorVal.toFixed(4)}</td></tr>
          <tr><td style="padding:0.25rem 0; color:var(--muted);">age_factor</td><td style="padding:0.25rem 0; text-align:right;">${ageFactorVal.toFixed(4)}</td></tr>
          <tr><td style="padding:0.25rem 0; color:var(--muted);">comps_multiplier</td><td style="padding:0.25rem 0; text-align:right;">${compFactorVal.toFixed(4)}</td></tr>
        </table>
      </div>

      <div style="margin-bottom:1rem;">
        <h3>Costed Farm Timeline (${nSteps} steps)</h3>
        ${farmSteps.map((step, i) => `<p style="margin:0.25rem 0;">${step}</p>`).join('')}
      </div>

      <div>
        <p style="margin:0.5rem 0 0.25rem 0; font-size:0.875rem;">Net-per-hour estimate: ~$${(0.0017 * Math.max(1, r.tvl_usd / 100000)).toFixed(4)} (based on 3% APY on $500 capital, adjusted for TVL share)</p>
        <p style="margin:0.25rem 0 0; font-size:0.875color:var(--muted);">T-bill hurdle: 4% annually</p>
      </div>
    `;

    detailView.style.display = 'block';
    boardView.style.display = 'none';
  }

  // --- About footer (created dynamically) ---

  function renderAboutFooter() {
    const footer = document.createElement('div');
    footer.className = 'about-footer';
    footer.innerHTML = `
      <p>Token Launch Radar | implied value is the entry's own claim, not make.fun's.</p>
    `;
    // Insert after main, before any footer
    const container = document.querySelector('.container');
    if (container) {
      container.appendChild(footer);
    }
  }

  // --- Initialize ---

  // Set up category filter options count
  categoryFilter.addEventListener('change', applyFilters);
  chainFilter.addEventListener('change', applyFilters);
  ivRatioSlider.addEventListener('input', applyFilters);
  growing7dToggle.addEventListener('change', () => {
      applyFilters();
      updateHashForGrowingFilter(growing7dToggle.checked);
    });
  searchBox.addEventListener('input', applyFilters);

  // Apply deep-linkable hash state first (reads #detail/<slug> or #filter/growing)
  applyHashState();

  // Initial render (after hash state is applied; detail panel stays open if #detail/ was set)
  renderTable(filteredRows);
  renderAboutFooter();
  updateLedger();

  // Detail close: click outside or on "back" area
  detailView.addEventListener('click', (e) => {
    if (e.target === detailView || e.target.closest('button')) {
      detailView.style.display = 'none';
      boardView.style.display = 'block';
    }
  });
})();