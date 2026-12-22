/* =====================================================
   BATCH PICKER — bantu pilih batch untuk input MIGO
   Muat SETELAH app.js:  <script src="batch-picker.js"></script>
   Sumber data: tab Reservation, Stock_MMBE, GI_MIGO (sudah dibaca app.js)
===================================================== */
(function () {
  const CLOSED_RES = ["DLFL", "CLSD", "DEL", "DELETED", "FINAL"];
  const el = id => document.getElementById(id);
  const sel = {};          // HANYA pilihan manual user per item reservation (bertahan saat auto-refresh)
  let mode = "res";
  let view = [];           // hasil alokasi terakhir, dipakai tombol "Salin semua"

  /* ---- Batch yang tersedia untuk 1 material, urut rekomendasi ---- */
  function batchesFor(material, ccHint) {
    const life = state.lifeM;
    const used = {}, ccs = {}, closed = {};

    state.monitoring.forEach(r => {
      const k = key(r.material, r.sloc, r.batch);
      used[k] = (used[k] || 0) + r.usedM;
      if (r.cc) (ccs[k] = ccs[k] || new Set()).add(r.cc);
      if (r.closed) closed[k] = true;
    });

    return state.stock
      .filter(s => s.material === material && s.stockSAPm > 0 && !closed[key(s.material, s.sloc, s.batch)])
      .map(s => {
        const k = key(s.material, s.sloc, s.batch);
        const u = used[k] || 0;
        const r = u % life;
        const cc = ccs[k] ? [...ccs[k]] : [];
        return {
          ...s, jenis: jenisOf(s.sloc), usedM: u,
          remM: u > 0 && r > 0 ? life - r : 0,
          cc, sameCC: !!ccHint && cc.includes(ccHint)
        };
      })
      .sort((a, b) =>
        (b.sameCC - a.sameCC) ||
        ((b.remM > 0) - (a.remM > 0)) ||
        ((b.fisik > 0) - (a.fisik > 0)) ||
        a.sloc.localeCompare(b.sloc) ||
        a.batch.localeCompare(b.batch)
      );
  }

  const optLabel = (b, i) =>
    `${i === 0 ? "★ " : ""}${b.batch} · ${b.sloc} ${b.jenis} · sisa ${fmtM(b.remM)} · SAP ${fmtM(b.stockSAPm)} · fisik ${fmt(b.fisik, 0)}`;

  function detail(b, leftM) {
    if (!b) return '<span class="cc-missing">Tidak ada batch tersedia</span>';
    const tags = [];
    if (b.remM > 0) tags.push('<span class="status status-warning">Lanjutkan batch ini (ada sisa umur)</span>');
    if (b.fisik <= 0) tags.push('<span class="status status-danger">Fisik gudang 0 — cek dulu</span>');
    if (leftM !== undefined && leftM < 0) tags.push('<span class="status status-danger">Stok SAP kurang untuk qty open</span>');
    const after = leftM === undefined ? "" : ` · Sisa stok setelah item ini <b>${fmtM(Math.max(leftM, 0))}</b>`;
    return `Stock SAP <b>${fmtM(b.stockSAPm)}</b> · Fisik <b>${fmt(b.fisik, 0)}</b> pcs · ` +
           `Terpakai ${fmtM(b.usedM)} · Sisa umur <b>${fmtM(b.remM)}</b> · CC: ${esc(b.cc.join(", ") || "-")}${after} ${tags.join(" ")}`;
  }

  /* ---- Reservation terbuka ---- */
  function openReservations() {
    return (state.data.Reservation || []).map(r => ({
      no: text(r.Reservation_No), item: text(r.Item), material: text(r.Material),
      openM: milli(r.Req_Qty) - milli(r.Withdrawn_Qty),
      prod: text(r.Prod_Order), cc: text(r.Cost_Center), status: text(r.Status).toUpperCase()
    })).filter(r => r.no && r.material && r.openM > 0 && !CLOSED_RES.includes(r.status));
  }

  /* ---- Alokasi batch per item (urut nomor item) ----
     Pilihan manual didahulukan; item lain otomatis memakai batch rekomendasi
     yang stok SAP-nya masih cukup, lalu pindah ke batch berikutnya bila habis. */
  function allocate(items) {
    const sorted = items.slice().sort((a, b) => text(a.item).localeCompare(text(b.item), undefined, { numeric: true }));
    const rows = sorted.map(it => ({ it, k: key(it.no, it.item, it.material), list: batchesFor(it.material, it.cc), b: null, leftM: 0 }));
    const left = {};
    rows.forEach(r => r.list.forEach(x => { left[key(x.material, x.sloc, x.batch)] = x.stockSAPm; }));
    const take = (r, b) => { const kb = key(b.material, b.sloc, b.batch); left[kb] -= r.it.openM; r.b = b; r.leftM = left[kb]; };

    rows.forEach(r => {                                   // 1) pilihan manual
      const b = r.list.find(x => x.batch + "|" + x.sloc === sel[r.k]);
      if (b) take(r, b);
    });
    rows.forEach(r => {                                   // 2) otomatis
      if (r.b || !r.list.length) return;
      take(r, r.list.find(x => left[key(x.material, x.sloc, x.batch)] >= r.it.openM) || r.list[0]);
    });
    return rows;
  }

  function renderRes() {
    const all = openReservations();
    el("bpResList").innerHTML = [...new Set(all.map(r => r.no))].map(n => `<option value="${esc(n)}">`).join("");

    const box = el("bpResult");
    const no = text(el("bpRes").value).toLowerCase();
    view = [];

    if (!all.length) { box.innerHTML = '<p class="muted">Belum ada data di tab Reservation (atau semua sudah terambil).</p>'; return; }
    if (!no) { box.innerHTML = `<p class="muted">${new Set(all.map(r => r.no)).size} reservation terbuka. Ketik / pilih nomor reservation.</p>`; return; }

    const items = all.filter(r => r.no.toLowerCase() === no);
    if (!items.length) { box.innerHTML = '<p class="muted">Reservation tidak ditemukan / sudah selesai.</p>'; return; }

    view = allocate(items);

    box.innerHTML = `
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:0 0 8px">
      <button class="btn btn-primary bp-copy-all">Salin semua batch (${view.length} item)</button>
      <button class="btn seg-btn bp-copy-sloc">Salin semua SLoc</button>
      <span class="muted" style="margin:0">Urut per item. Di MIGO klik sel Batch baris pertama, lalu Ctrl+V.</span>
    </div>
    <div class="table-wrap"><table><thead><tr>
      <th>Item</th><th>Material</th><th class="num">Qty Open</th><th>Prod Order</th><th>Cost Center</th><th>Batch</th><th>Detail batch</th><th></th>
    </tr></thead><tbody>${view.map(({ it, k, list, b, leftM }) => `<tr data-k="${esc(k)}">
        <td>${esc(it.item || "-")}</td><td><strong>${esc(it.material)}</strong></td>
        <td class="num">${fmtM(it.openM)}</td><td>${esc(it.prod || "-")}</td><td>${esc(it.cc || "-")}</td>
        <td>${list.length ? `<select class="bp-sel">${list.map((x, i) =>
              `<option value="${esc(x.batch + "|" + x.sloc)}" ${x === b ? "selected" : ""}>${esc(optLabel(x, i))}</option>`).join("")}</select>` : "-"}</td>
        <td class="bp-detail">${detail(b, b ? leftM : undefined)}</td>
        <td>${b ? `<button class="btn btn-primary bp-copy" data-batch="${esc(b.batch)}">Salin batch</button>` : ""}</td>
      </tr>`).join("")}</tbody></table></div>`;
  }

  /* ---- Cari via material ---- */
  function renderMat() {
    const mats = [...new Set([...state.stock.map(s => s.material), ...(state.data.Material_MRP || []).map(r => text(r.Material))].filter(Boolean))].sort();
    el("bpMatList").innerHTML = mats.map(m => `<option value="${esc(m)}">`).join("");

    const box = el("bpResult");
    const m = text(el("bpMat").value);
    if (!m) { box.innerHTML = '<p class="muted">Ketik / pilih material tool, batch yang tersedia muncul otomatis.</p>'; return; }

    const list = batchesFor(m, "");
    if (!list.length) { box.innerHTML = '<p class="cc-missing">Tidak ada batch tersedia untuk material ini.</p>'; return; }

    box.innerHTML = `<div class="table-wrap"><table><thead><tr>
      <th>#</th><th>Batch</th><th>SLoc</th><th>Jenis</th><th class="num">Stock SAP</th><th class="num">Fisik (pcs)</th>
      <th class="num">Terpakai</th><th class="num">Sisa Umur</th><th>CC terakhir</th><th>Catatan</th><th></th>
    </tr></thead><tbody>${list.map((b, i) => `<tr>
      <td>${i === 0 ? "★" : i + 1}</td><td><strong>${esc(b.batch)}</strong></td><td>${esc(b.sloc)}</td><td>${jenisBadge(b.jenis)}</td>
      <td class="num">${fmtM(b.stockSAPm)}</td><td class="num">${fmt(b.fisik, 0)}</td>
      <td class="num">${fmtM(b.usedM)}</td><td class="num"><strong>${fmtM(b.remM)}</strong></td>
      <td>${esc(b.cc.join(", ") || "-")}</td>
      <td>${b.remM > 0 ? statusBadge("Lanjutkan dulu", "warning") : ""} ${b.fisik <= 0 ? statusBadge("Fisik 0", "danger") : ""}</td>
      <td><button class="btn btn-primary bp-copy" data-batch="${esc(b.batch)}">Salin</button></td>
    </tr>`).join("")}</tbody></table></div>`;
  }

  window.renderBatchPicker = function () {
    el("bpResBox").classList.toggle("hidden", mode !== "res");
    el("bpMatBox").classList.toggle("hidden", mode !== "mat");
    document.querySelectorAll(".seg-btn[data-mode]").forEach(b => b.classList.toggle("active", b.dataset.mode === mode));
    mode === "res" ? renderRes() : renderMat();
    reportHeight();
  };

  function copy(txt, msg) {
    const done = () => { const m = el("bpMsg"); m.textContent = msg; m.className = "form-msg ok"; };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, done);
    else { const t = document.createElement("textarea"); t.value = txt; document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove(); done(); }
  }

  /* ---- Sambungkan ke app.js ---- */
  const baseRenderAll = renderAll;
  renderAll = function () {
    baseRenderAll();
    const ae = document.activeElement;
    if (ae && ae.classList && ae.classList.contains("bp-sel")) return;   // jangan tutup dropdown yang sedang dibuka
    renderBatchPicker();
  };

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll(".seg-btn[data-mode]").forEach(b => b.addEventListener("click", () => { mode = b.dataset.mode; renderBatchPicker(); }));
    el("bpRes").addEventListener("input", renderBatchPicker);
    el("bpMat").addEventListener("input", renderBatchPicker);

    el("bpResult").addEventListener("change", e => {
      if (!e.target.classList.contains("bp-sel")) return;
      sel[e.target.closest("tr").dataset.k] = e.target.value;
      renderRes();                                  // hitung ulang alokasi item lain
    });

    el("bpResult").addEventListener("click", e => {
      const one = e.target.closest(".bp-copy");
      if (one) return copy(one.dataset.batch, `Batch ${one.dataset.batch} disalin — tempel di MIGO.`);

      // satu nilai per baris (urut item), pakai CRLF agar terbaca SAP GUI sebagai baris terpisah
      if (e.target.closest(".bp-copy-all")) {
        const lines = view.map(r => (r.b ? r.b.batch : ""));
        return copy(lines.join("\r\n"), `${lines.filter(Boolean).length} batch disalin. Di MIGO klik sel Batch baris pertama, lalu Ctrl+V.`);
      }
      if (e.target.closest(".bp-copy-sloc")) {
        const lines = view.map(r => (r.b ? r.b.sloc : ""));
        return copy(lines.join("\r\n"), `${lines.filter(Boolean).length} SLoc disalin. Di MIGO klik sel SLoc baris pertama, lalu Ctrl+V.`);
      }
    });
  });
})();
