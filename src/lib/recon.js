'use strict';
// src/lib/recon.js — payment→invoice reconciliation engine.
//
// Design follows production patterns researched from real-time payment
// reconciliation systems:
//   • ordered rules, most specific first (reference > VA+amount > amount+client)
//   • confidence 0..1; ≥ AUTO threshold applies automatically,
//     between REVIEW..AUTO goes to the human review queue,
//     below REVIEW stays unmatched (investigation)
//   • FX tolerance: invoice currency vs payment currency may differ (clients
//     pay USD into a virtual account, invoice in USD, settle INR) — match on
//     INR value when available, else on invoice currency with tolerance
//   • idempotent: every payment processed exactly once (status machine)
//   • grouped payments: subset-sum across that client's open invoices
//   • every decision (even "no match") writes match_candidates + audit

const { getDb } = require('./db');
const { normaliseRef, levenshtein, nameSimilarity, findSubsetSum, nowIso } = require('./util');
const { audit } = require('./audit');
const { deliverUnlock } = require('./unlock');
const config = require('./config');
const log = require('./logger');

const AUTO = config.RECON_AUTO_APPLY_THRESHOLD;     // 0.90
const REVIEW = config.RECON_REVIEW_THRESHOLD;       // 0.70
const TOL_ABS = config.RECON_TOLERANCE_ABS;         // minor units
const TOL_REL = config.RECON_TOLERANCE_REL;         // 0.005

// ── Helpers ───────────────────────────────────────────────────────────────────

function openInvoicesForClient(clientId) {
  return getDb().prepare(`SELECT * FROM invoices
    WHERE client_id = ? AND status IN ('sent','partially_paid') ORDER BY issued_at`)
    .all(clientId);
}

function allOpenInvoices() {
  return getDb().prepare(`SELECT i.*, c.name AS client_name FROM invoices i
    JOIN clients c ON c.id = i.client_id
    WHERE i.status IN ('sent','partially_paid') ORDER BY i.issued_at`).all();
}

/** Outstanding minor units for an invoice (in invoice currency). */
function outstanding(inv) { return inv.amount_due - inv.amount_settled; }

/** Amount difference vs outstanding, with FX-aware tolerance band. */
function withinTolerance(payAmountMinor, invoiceCurrency, invOutstandingMinor, payment) {
  // Same currency → direct compare
  if (payment.currency === invoiceCurrency) {
    const diff = payAmountMinor - invOutstandingMinor;
    const tol = Math.max(TOL_ABS, Math.round(invOutstandingMinor * TOL_REL));
    return { same: Math.abs(diff) <= tol, diff, tol };
  }
  // Cross-currency: convert payment to INR using best available rate
  const payInr = paymentInrValue(payment);
  if (payInr === null) return { same: false, diff: null, tol: null, reason: 'no fx' };
  // Invoice in INR? compare directly. Otherwise we need invoice→INR; not
  // available without a rate table, so treat as non-matching on amount only.
  if (invoiceCurrency === 'INR') {
    const diff = payInr - invOutstandingMinor;
    const tol = Math.max(TOL_ABS, Math.round(invOutstandingMinor * TOL_REL));
    return { same: Math.abs(diff) <= tol, diff, tol };
  }
  return { same: false, diff: null, tol: null, reason: 'cross-ccy-no-inr' };
}

/** Best INR value (minor) of a payment, or null. */
function paymentInrValue(p) {
  if (p.currency === 'INR') return p.amount;
  if (p.settled_inr !== null && p.settled_inr !== undefined) return p.settled_inr;
  if (p.fx_rate) return Math.round(p.amount * p.fx_rate);
  return null;
}

/** Candidate invoice must plausibly belong to the payment's client. */
function clientOf(db, payment) {
  if (payment.client_id) return payment.client_id;
  return null;
}

/** Extract reference tokens (invoice numbers) from narration. */
function refTokens(s) {
  const norm = normaliseRef(s);
  if (!norm) return [];
  return [norm];
}

/** Match a token against invoice numbers (exact or small edit distance). */
function tokenMatchesInvoice(token, invoice) {
  const invNo = normaliseRef(invoice.invoice_no);
  if (!token || !invNo) return { hit: false };
  if (token === invNo) return { hit: true, exact: true };
  // token CONTAINS the invoice number (e.g. "INV202600001PAYMENT")
  if (token.includes(invNo) || invNo.includes(token)) return { hit: true, contains: true };
  const d = levenshtein(token, invNo);
  if (d <= 2 && invNo.length >= 8) return { hit: true, fuzzy: d };
  return { hit: false };
}

// ── Engine ────────────────────────────────────────────────────────────────────

/**
 * Process one payment through the rule cascade.
 * Returns { outcome, candidates, applied } — outcome ∈
 * 'auto_applied' | 'review' | 'unmatched' | 'already_done'
 */
function processPayment(paymentId) {
  const db = getDb();
  return db.tx(() => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
    if (!p) throw new Error(`payment ${paymentId} not found`);
    if (p.status === 'allocated' || p.status === 'matched') {
      return { outcome: 'already_done', candidates: [], applied: null };
    }

    const candidates = buildCandidates(p);

    // Record every candidate for audit regardless of outcome
    for (const c of candidates) {
      db.prepare(`INSERT INTO match_candidates (payment_id, invoice_id, rule, confidence, detail, status, created_at, updated_at)
                  VALUES (?,?,?,?,?,?,?,?)`)
        .run(p.id, c.invoice_id, c.rule, c.confidence, JSON.stringify(c.detail), 'suggested', nowIso(), nowIso());
    }

    // No candidates → unmatched (investigation queue)
    if (!candidates.length) {
      db.prepare('UPDATE payments SET status = ?, updated_at = ? WHERE id = ?')
        .run('orphan', nowIso(), p.id);
      audit({ action: 'recon.unmatched', entityType: 'payment', entityId: p.id,
              after: { reason: 'no candidates' } });
      return { outcome: 'unmatched', candidates: [], applied: null };
    }

    // Ambiguity guard: a second candidate only forces review when it is a
    // genuine rival — similar confidence AND a comparable amount fit. A weak
    // trailing "ref mentions another invoice" never vetoes a strong match.
    const best = candidates[0];
    const ambiguous = candidates.length > 1 && (() => {
      const second = candidates[1];
      const confClose = (best.confidence - second.confidence) < 0.05;
      const fitClose = (FIT_RANK[second.fit || 'none'] || 0) >= (FIT_RANK[best.fit || 'none'] || 0);
      return confClose && fitClose;
    })();

    if (best.confidence >= AUTO && !ambiguous) {
      const applied = applyMatch(p, best, { auto: true });
      return { outcome: 'auto_applied', candidates, applied };
    }

    // Review queue
    db.prepare('UPDATE payments SET status = ?, updated_at = ? WHERE id = ?')
      .run('review', nowIso(), p.id);
    db.prepare(`UPDATE match_candidates SET status = 'suggested', updated_at = ? WHERE payment_id = ?`)
      .run(nowIso(), p.id);
    audit({ action: 'recon.review_queue', entityType: 'payment', entityId: p.id,
            after: { best: { invoice: best.invoice_id, confidence: best.confidence, rule: best.rule }, ambiguous } });
    return { outcome: 'review', candidates, applied: null };
  });
}

/** Amount-fit classification for tie-breaking in ambiguity analysis. */
function amountFit(tol, invOutstanding) {
  if (tol.same) return 'exact';
  if (tol.diff !== null && tol.diff > 0) return 'over';
  if (tol.diff !== null) return 'under';
  return 'none';
}
const FIT_RANK = { exact: 3, over: 2, under: 1, none: 0 };

/**
 * Build ordered candidate list for a payment. Pure function (reads DB).
 * TRUE cascade: each stage only runs if no earlier stage produced a
 * candidate, so a strong explanation suppresses weak ones:
 *   S1 reference-driven (exact/contains/fuzzy × amount fit)
 *   S2 VA-attributed exact amount
 *   S3 VA-attributed subset-sum (grouped payment)
 *   S4 VA-attributed partial (≥20% of an open invoice)
 *   S5 amount + unique client-name attribution
 * Confidences (auto-apply threshold 0.90):
 *   exact ref            0.98   ref contains       0.95
 *   ref fuzzy            0.93   ref overpay        0.92/0.90
 *   ref partial ≥20%     0.91   va exact amount    0.95
 *   subset (unique)      0.91   va partial         0.91
 *   amount+name unique   0.91   ref tiny amount    0.75 (review)
 */
function buildCandidates(p) {
  const db = getDb();
  const out = [];

  const clientId = clientOf(db, p);
  const pool = clientId ? openInvoicesForClient(clientId) : allOpenInvoices();
  const tokens = refTokens(p.payer_reference);

  // S1: reference-driven. Ordered sub-cascade:
  //   a) token exactly names an OPEN invoice → strong candidate; suppress
  //      all weaker reference interpretations (sequential invoice numbers
  //      are edit-distance-1 apart — fuzzy must never rival an exact hit)
  //   b) token exactly names a CLOSED invoice → likely double payment /
  //      mis-posting → review candidate, never auto
  //   c) unique fuzzy/contains hit → typo-tolerant candidate
  //   d) multiple fuzzy hits (sequential numbers) → ambiguous, review
  {
    const exactOpen = [];
    const exactClosed = [];
    const fuzzyHits = [];
    for (const token of tokens) {
      for (const inv of pool) {
        const m = tokenMatchesInvoice(token, inv);
        if (m.hit) {
          if (m.exact) exactOpen.push({ inv, m, token });
          else fuzzyHits.push({ inv, m, token });
        }
      }
      // closed-invoice check (reference names an invoice that is no longer open)
      if (!exactOpen.length) {
        const closed = db.prepare(`SELECT i.invoice_no, i.id, i.status FROM invoices i
                                   WHERE i.status NOT IN ('sent','partially_paid')`).all();
        for (const inv of closed) {
          if (token === normaliseRef(inv.invoice_no)) {
            exactClosed.push({ inv, token });
          }
        }
      }
    }
    if (exactOpen.length) {
      for (const { inv, m, token } of exactOpen) {
        const tol = withinTolerance(p.amount, inv.currency, outstanding(inv), p);
        const fit = amountFit(tol, outstanding(inv));
        let rule, conf;
        if (fit === 'exact') {
          rule = 'exact_ref'; conf = 0.98;
        } else if (fit === 'over') {
          rule = 'exact_ref_overpay'; conf = 0.92;
        } else if (fit === 'under' && p.amount >= Math.round(outstanding(inv) * 0.2)) {
          rule = 'exact_ref_partial'; conf = 0.91;
        } else {
          rule = 'ref_only_amount_off'; conf = 0.75;
        }
        if (clientId && inv.client_id === clientId) conf = Math.min(0.99, conf + 0.01);
        out.push({ invoice_id: inv.id, rule, confidence: conf, fit,
                   detail: { token, match: m, tolerance: tol, invoice_no: inv.invoice_no } });
      }
    } else if (exactClosed.length) {
      const { inv, token } = exactClosed[0];
      out.push({ invoice_id: inv.id, rule: 'ref_paid_invoice', confidence: 0.70, fit: 'none',
                 detail: { token, closedStatus: inv.status, invoice_no: inv.invoice_no,
                           note: 'reference names an invoice that is already closed — possible duplicate payment' } });
    } else if (fuzzyHits.length >= 1) {
      // Keep every fuzzy hit as a candidate; amount-fit ranks them. A typo
      // against sequential invoice numbers is disambiguated by the amount:
      // the invoice whose outstanding the payment actually fits wins.
      for (const { inv, m, token } of fuzzyHits) {
        const tol = withinTolerance(p.amount, inv.currency, outstanding(inv), p);
        const fit = amountFit(tol, outstanding(inv));
        let rule, conf;
        if (fit === 'exact') { rule = m.contains ? 'ref_contains' : 'ref_fuzzy'; conf = 0.93; }
        else if (fit === 'over') { rule = 'ref_fuzzy_overpay'; conf = 0.90; }
        else if (fit === 'under' && p.amount >= Math.round(outstanding(inv) * 0.2)) {
          rule = 'ref_fuzzy_partial'; conf = 0.89;
        } else { rule = 'ref_only_amount_off'; conf = 0.68; }
        if (clientId && inv.client_id === clientId) conf = Math.min(0.99, conf + 0.01);
        out.push({ invoice_id: inv.id, rule, confidence: conf, fit,
                   detail: { token, match: m, tolerance: tol, invoice_no: inv.invoice_no } });
      }
    }
  }

  // S2/S3/S4: VA-attributed client, amount-driven. Only when the reference
  // stage produced nothing actionable (a ref_only_amount_off candidate means
  // the payer DID cite an invoice — don't second-guess with amount heuristics).
  const s1Actionable = out.some((c) => c.rule !== 'ref_only_amount_off');
  if (!s1Actionable && !out.length && clientId) {
    const mine = pool.filter((inv) => inv.client_id === clientId);
    // S2 exact amount
    for (const inv of mine) {
      const tol = withinTolerance(p.amount, inv.currency, outstanding(inv), p);
      if (tol.same) {
        out.push({ invoice_id: inv.id, rule: 'va_client_amount', confidence: 0.95,
                   fit: 'exact',
                   detail: { tolerance: tol, invoice_no: inv.invoice_no } });
      }
    }
    // S3 subset-sum across open invoices of this client (single composite candidate)
    if (!out.length && mine.length >= 2 && mine.length <= 8) {
      const sameCcy = mine.filter((inv) => inv.currency === p.currency);
      if (sameCcy.length >= 2) {
        const items = sameCcy.map((inv) => ({ id: inv.id, value: outstanding(inv) }));
        const subset = findSubsetSum(items, p.amount, Math.max(TOL_ABS, Math.round(p.amount * TOL_REL)));
        if (subset && subset.length >= 2) {
          const byId = new Map(sameCcy.map((inv) => [inv.id, inv]));
          const plan = subset.map((c) => ({ invoice_id: c.id, amount: c.value }));
          out.push({ invoice_id: plan[0].invoice_id, rule: 'subset', confidence: 0.91,
                     fit: 'exact',
                     detail: { subset: plan.map((s) => s.invoice_id),
                               subset_sum: plan.reduce((a, b) => a + b.amount, 0),
                               invoice_no: byId.get(plan[0].invoice_id).invoice_no,
                               plan } });
        }
      }
    }
    // S4 partial: payment < outstanding but ≥ 20% of it. Production reality:
    // without a reference, a partial is rarely confidently attributable —
    // human review (matches researched 75%-tier behaviour).
    if (!out.length) {
      for (const inv of mine) {
        if (inv.currency !== p.currency) continue;
        const out_ = outstanding(inv);
        if (p.amount < out_ && p.amount >= Math.round(out_ * 0.2)) {
          out.push({ invoice_id: inv.id, rule: 'partial', confidence: 0.75, fit: 'under',
                     detail: { paid: p.amount, outstanding: out_, invoice_no: inv.invoice_no } });
        }
      }
    }
  }

  // S5: amount+client where client inferred from payer name (no VA)
  if (!out.length && !clientId && p.payer_name) {
    const byName = new Map();
    for (const inv of pool) {
      const sim = nameSimilarity(p.payer_name, inv.client_name || '');
      if (sim >= 0.85) {
        const tol = withinTolerance(p.amount, inv.currency, outstanding(inv), p);
        if (tol.same) {
          byName.set(inv.id, { invoice_id: inv.id, rule: 'amount_client', confidence: 0.91,
                               fit: 'exact',
                               detail: { nameSim: sim, tolerance: tol, invoice_no: inv.invoice_no } });
        }
      }
    }
    if (byName.size === 1) out.push(...byName.values());
    // multiple name-matched candidates of equal strength → let review decide
  }

  // Dedup by invoice keeping highest confidence, then sort
  const best = new Map();
  for (const c of out) {
    const prev = best.get(c.invoice_id);
    if (!prev || c.confidence > prev.confidence) best.set(c.invoice_id, c);
  }
  return [...best.values()].sort((a, b) => b.confidence - a.confidence);
}

/**
 * Apply a match: create allocation(s), update invoice, trigger unlock if paid.
 * Must run inside a transaction. Returns what happened.
 */
function applyMatch(payment, candidate, { auto = false, userId = null, allocations = null } = {}) {
  const db = getDb();
  const now = nowIso();

  const inv = db.prepare('SELECT * FROM invoices WHERE id = ?').get(candidate.invoice_id);
  if (!inv) throw new Error(`invoice ${candidate.invoice_id} not found`);
  if (!['sent', 'partially_paid'].includes(inv.status)) {
    throw new Error(`invoice ${candidate.invoice_id} not open (${inv.status})`);
  }

  // Determine allocation plan
  // 1. explicit plan from caller (review UI override)
  // 2. plan carried by composite candidates (subset rule)
  // 3. default single-invoice plan
  let plan = allocations;
  if (!plan && candidate.detail && typeof candidate.detail === 'object' && Array.isArray(candidate.detail.plan)) {
    plan = candidate.detail.plan.map((s) => ({ invoice_id: s.invoice_id, amount: s.amount }));
  }
  if (!plan) {
    const out_ = outstanding(inv);
    let allocAmount;
    if (payment.currency === inv.currency) {
      // Overpay → allocate up to outstanding; remainder stays on payment
      allocAmount = Math.min(payment.amount, out_);
    } else {
      // cross-currency: allocate full INR-equivalent; invoice settled in INR
      const payInr = paymentInrValue(payment);
      allocAmount = Math.min(payInr ?? payment.amount, out_);
    }
    plan = [{ invoice_id: inv.id, amount: allocAmount }];
  }

  // Execute plan (may cover several invoices for subset matches)
  const results = [];
  let totalAllocated = 0;
  const planInvoiceIds = new Set(plan.map((s) => s.invoice_id));
  for (const step of plan) {
    const inv2 = db.prepare('SELECT * FROM invoices WHERE id = ?').get(step.invoice_id);
    const out2 = outstanding(inv2);
    const amt = Math.min(step.amount, out2);
    if (amt <= 0) continue;
    db.prepare(`INSERT INTO allocations (payment_id, invoice_id, amount, fx_rate,
                decided_by, decided_by_user_id, auto_applied, decided_at, created_at)
                VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(payment.id, step.invoice_id, amt,
           payment.fx_rate || null, auto ? 'engine' : 'human', userId || null, auto ? 1 : 0, now, now);
    const newSettled = inv2.amount_settled + amt;
    let newStatus;
    if (newSettled >= inv2.amount_due - Math.max(TOL_ABS, Math.round(inv2.amount_due * TOL_REL))) {
      newStatus = 'paid';
      if (inv2.paid_at === null) {
        db.prepare('UPDATE invoices SET amount_settled = ?, status = ?, paid_at = ?, updated_at = ? WHERE id = ?')
          .run(newSettled, newStatus, now, now, step.invoice_id);
      } else {
        db.prepare('UPDATE invoices SET amount_settled = ?, status = ?, updated_at = ? WHERE id = ?')
          .run(newSettled, newStatus, now, now, step.invoice_id);
      }
    } else {
      newStatus = 'partially_paid';
      db.prepare('UPDATE invoices SET amount_settled = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(newSettled, newStatus, now, step.invoice_id);
    }
    totalAllocated += amt;
    results.push({ invoice_id: step.invoice_id, allocated: amt, newStatus });

    // PAY-TO-UNLOCK: paid (or overpaid) ⇒ unlock deliverables automatically
    if (newStatus === 'paid' || newStatus === 'overpaid') {
      const unlocked = deliverUnlock(inv2.id, {
        reason: `invoice_${newStatus}`,
        auto: true,
        userId: userId || null,
      });
      results.push({ invoice_id: step.invoice_id, unlocked: unlocked.length });
    }
  }

  // Overpay detection: payment exceeded what the plan could absorb → mark
  // the invoice(s) overpaid (remainder stays on the payment as credit).
  const paymentValue = payment.currency === inv.currency
    ? payment.amount : (paymentInrValue(payment) ?? payment.amount);
  const remainder = paymentValue - totalAllocated;
  const overpayTol = Math.max(TOL_ABS, Math.round(paymentValue * TOL_REL));
  if (remainder > overpayTol) {
    for (const invId of planInvoiceIds) {
      const i2 = db.prepare('SELECT status FROM invoices WHERE id = ?').get(invId);
      if (i2 && i2.status === 'paid') {
        db.prepare('UPDATE invoices SET status = ?, updated_at = ? WHERE id = ?')
          .run('overpaid', now, invId);
        results.push({ invoice_id: invId, overpayRemainder: remainder });
      }
    }
  }

  // Payment status: fully allocated?
  const paymentFullyUsed = payment.currency === inv.currency
    ? totalAllocated >= payment.amount - Math.max(TOL_ABS, Math.round(payment.amount * TOL_REL))
    : totalAllocated > 0; // cross-ccy: any allocation marks allocated
  const newPayStatus = paymentFullyUsed ? 'allocated' : 'partially_allocated_ok';
  if (!['allocated', 'matched', 'partially_allocated_ok'].includes(payment.status)) {
    db.prepare('UPDATE payments SET status = ?, client_id = ?, updated_at = ? WHERE id = ?')
      .run(newPayStatus === 'allocated' ? 'allocated' : 'review', // partial stays reviewable
           inv.client_id, now, payment.id);
  }

  // Mark candidate accepted, others superseded
  db.prepare(`UPDATE match_candidates SET status = 'accepted', updated_at = ?
              WHERE payment_id = ? AND invoice_id = ?`)
    .run(now, payment.id, candidate.invoice_id);
  db.prepare(`UPDATE match_candidates SET status = 'superseded', updated_at = ?
              WHERE payment_id = ? AND status = 'suggested' AND invoice_id != ?`)
    .run(now, payment.id, candidate.invoice_id);

  audit({ actorType: auto ? 'system' : 'user', actorId: userId || null,
          actorLabel: auto ? 'recon-engine' : undefined,
          action: auto ? 'recon.auto_apply' : 'recon.human_apply',
          entityType: 'payment', entityId: payment.id,
          before: { status: payment.status }, after: { allocations: results } });

  return { allocations: results, paymentStatus: newPayStatus };
}

/** Review-queue actions (human-in-the-loop). */
function acceptCandidate(paymentId, candidateId, { userId, allocations = null, actorLabel } = {}) {
  const db = getDb();
  return db.tx(() => {
    const cand = db.prepare('SELECT * FROM match_candidates WHERE id = ? AND payment_id = ?')
      .get(candidateId, paymentId);
    if (!cand || cand.status !== 'suggested') throw new Error('candidate not in suggested state');
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
    const applied = applyMatch(p, { invoice_id: cand.invoice_id }, { auto: false, userId, allocations });
    return applied;
  });
}

function rejectPayment(paymentId, { userId, note } = {}) {
  const db = getDb();
  return db.tx(() => {
    const p = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
    if (!p) throw new Error('payment not found');
    db.prepare('UPDATE payments SET status = ?, updated_at = ? WHERE id = ?').run('orphan', nowIso(), paymentId);
    db.prepare(`UPDATE match_candidates SET status = 'rejected', updated_at = ? WHERE payment_id = ? AND status = 'suggested'`)
      .run(nowIso(), paymentId);
    audit({ actorType: 'user', actorId: userId, action: 'recon.reject',
            entityType: 'payment', entityId: paymentId, after: { note: note || null } });
    return { ok: true };
  });
}

/** Re-run the engine for all unallocated/review payments (scheduler or UI). */
function runSweep() {
  const db = getDb();
  const ps = db.prepare(`SELECT id FROM payments WHERE status IN ('unallocated','review') ORDER BY id`).all();
  const summary = { auto_applied: 0, review: 0, unmatched: 0, already_done: 0, errors: 0 };
  for (const { id } of ps) {
    try {
      const r = processPayment(id);
      summary[r.outcome] = (summary[r.outcome] || 0) + 1;
    } catch (e) {
      summary.errors += 1;
      log.error('recon sweep error', { paymentId: id, error: e.message });
    }
  }
  return summary;
}

module.exports = {
  processPayment, buildCandidates, applyMatch, acceptCandidate, rejectPayment,
  runSweep, withinTolerance, paymentInrValue,
  THRESHOLDS: { AUTO, REVIEW, TOL_ABS, TOL_REL },
};
