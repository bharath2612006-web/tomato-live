/**
 * Checks a model's text against what the tools returned. The text itself is never shown: the server
 * writes every answer from tool results (service.ts). A model whose text contradicts them is not
 * trusted to have picked the right tools either, and the rules choose instead. Patterns cannot catch
 * every false sentence, which is why correctness does not depend on this check.
 */
export type ToolTrace = { name: string; args: Record<string, unknown>; result: unknown };

export type VerifiedFacts = {
  status?: string;
  /** Statuses from list_my_orders, used when no single order was looked up. */
  listed_statuses?: string[];
  payment_status?: string;
  eta_minutes?: number | null;
  rider_assigned?: boolean;
  rider_name?: string | null;
  distances_m?: number[];
  /** Durations the tools reported in words ("ready 8.2 min ago"). They never vouch for an arrival time. */
  elapsed_min?: number[];
};

const ADV = '(?:(?:already|now|just|successfully|currently|still) )*';
const re = (s: string) => new RegExp(s, 'i');

/** What a sentence claims about the order -> the verified statuses in which that is true. */
const STATUS_CLAIMS: Array<[claim: string, pattern: RegExp, trueIn: string[]]> = [
  ['waiting for the restaurant', re(`\\bwaiting (?:for|on) (?:the |your )?(?:restaurant|kitchen)\\b.*\\b(?:accept|confirm)`), ['PLACED']],
  ['ACCEPTED', re(`\\b(?:accepted|confirmed) (?:it|your order|the order)\\b|\\border (?:has been |has |was |is )?${ADV}(?:accepted|confirmed)\\b|\\bit (?:has been|was|is) ${ADV}accepted\\b`), ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED']],
  ['being prepared', re(`\\b(?:preparing|cooking)\\b|\\bbeing (?:prepared|cooked|made)\\b|\\bin (?:the kitchen|preparation)\\b`), ['ACCEPTED']],
  ['READY', re(`\\b(?:is|it's) ${ADV}ready\\b|\\bready (?:for pickup|at the restaurant|and waiting|to be picked up)\\b`), ['READY']],
  ['was READY', re(`\\b(?:was|has been|became) ${ADV}(?:marked )?ready\\b`), ['READY', 'PICKED_UP', 'DELIVERED']],
  ['PICKED_UP', re(`\\bpicked (?:\\w+ ){0,2}up\\b|\\b(?:rider|driver|courier) ${ADV}(?:(?:has )?${ADV}collected|has ${ADV}(?:your|the) (?:order|food))\\b|\\bcollected (?:it|your|the|by)\\b|\\b(?:order|food|it|meal) (?:is|'s) ${ADV}with (?:the|your|a|our) (?:rider|driver|courier)\\b|\\b(?:has )?left the (?:restaurant|kitchen)\\b`), ['PICKED_UP', 'DELIVERED']],
  ['on the way to the customer', re(`\\bout for delivery\\b|\\b(?:on (?:its|the|their|his|her) way|heading|headed|coming) to you\\b|\\b(?:order|food) is ${ADV}on (?:its|the) way\\b`), ['PICKED_UP']],
  ['DELIVERED', re(`\\b(?:has been|was|is|got) ${ADV}delivered\\b|\\bdelivered (?:it|your order)\\b|\\b(?:order|food|it) (?:has )?${ADV}arrived\\b|\\b(?:on|at|outside) your door(?:step)?\\b|\\breached (?:you|your \\w+)\\b|\\bhanded (?:\\w+ ){0,3}to you\\b`), ['DELIVERED']],
  ['CANCELLED', re(`\\b(?:has been|was|is|got) ${ADV}cancell?ed\\b`), ['CANCELLED']],
];
const STATUS_WORD = /\bstatus(?: is|:)? (?:now |currently )?["'*`]*(placed|accepted|ready|picked[ _]up|delivered|cancell?ed)\b/i;

/** No tool reports any of these, so stating one as a cause is always invented. */
const UNVERIFIED_CAUSE = /\b(?:traffic|weather|rain(?:s|y|ing)?|storms?|flood(?:s|ing)?|accidents?|breakdowns?|broke down|broken down|puncture|flat ty?re|road ?(?:block|work|closure)s?|strike|festival|high demand|rush hour|short[- ]?staffed|under[- ]?staffed|staff shortage)\b|\b(?:kitchen|restaurant) is (?:very |really |quite )?busy\b/i;

const RIDER_ASSIGNED = re(`\\b(?:rider|driver|courier|delivery partner)\\b.*?\\b(?:is|has been|was|has) ${ADV}(?:assigned|on (?:the|their|his|her|its) way|heading|headed|near|nearby|close|about|around|at|arriving|arrived|coming|approaching|accepted|\\d)|\\bassigned (?:to )?(?:a|your|the) (?:rider|driver|courier)\\b`);
const RIDER_NAME = /\b(?:[Rr]ider|[Dd]river|[Cc]ourier)(?: is| named| called|,)? ([A-Z][a-z]+)\b/;
const PAID = re(`\\bpayment (?:of \\S+ )?(?:has |was |is |been )*${ADV}(?:succeeded|successful|confirmed|received|completed?|went through|gone through)\\b|\\b(?:received|confirmed) (?:your|the) payment\\b|\\byou(?:'ve| have) ${ADV}paid\\b`);
const REFUNDED = re(`\\b(?:has been|was|is|been|have) ${ADV}refunded\\b|\\brefunded (?:you|your|the)\\b|\\brefund (?:has been|was|is) ${ADV}(?:issued|processed|completed?|sent)\\b`);

/** The same facts, denied. "Not accepted" is false whenever "accepted" is true. */
const DENIED = /(?:\bnot|n't|\byet to)\s+(?:(?:yet|been|be|currently|actually)\s+)*(accepted|confirmed|received|ready|picked up|collected|delivered|cancell?ed)\b/i;
const DENIED_WHILE_TRUE: Record<string, string[]> = {
  accepted: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'], confirmed: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'],
  ready: ['READY', 'PICKED_UP', 'DELIVERED'], 'picked up': ['PICKED_UP', 'DELIVERED'], collected: ['PICKED_UP', 'DELIVERED'],
  delivered: ['DELIVERED'], canceled: ['CANCELLED'], cancelled: ['CANCELLED'],
};
const NO_RIDER = /\bno (?:rider|driver|courier) (?:has|is|was)\b.*\bassigned\b|\b(?:rider|driver|courier) (?:has|is|was)(?: not|n't) (?:yet )?(?:been )?assigned\b/i;

/** Words that make a clause something other than a claim about now: negations, conditions, the future. */
const HEDGE = /\b(?:not|never|no|nobody|cannot|once|when|until|unless|if|whether|before|will|would|should|to be|yet to|waiting (?:for|on)|finished|done)\b|n't\b/i;
const clausesOf = (text: string) => text.replace(/[’]/g, "'").split(/[.!?;,]+(?:\s+|$)|\s+(?:and|but|although|though|while|because|since|so)\s+/i).filter(Boolean);
/** The clause makes this claim, and nothing before the claim takes it back. */
function claims(clause: string, pattern: RegExp) {
  const m = pattern.exec(clause);
  return !!m && !HEDGE.test(clause.slice(0, m.index)) && !/\b(?:not|never)\b|n't\b/i.test(m[0]);
}

const DURATION = /(?:(\d+(?:\.\d+)?)\s*(?:h|hrs?|hours?)\b\s*(?:and\s*)?)?(?:(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?\s*min(?:ute)?s?\b)?/gi;
function durations(text: string) {
  return [...text.matchAll(DURATION)].filter((m) => m[1] || m[2]).map((m) => {
    const h = Number(m[1] ?? 0) * 60;
    const lo = h + Number(m[2] ?? 0);
    return { lo, hi: m[3] ? h + Number(m[3]) : lo, text: m[0].trim(), before: text.slice(0, m.index), after: text.slice(m.index + m[0].length) };
  });
}
const SPELLED_TIME = /\b(?:an|half an|one|two|three|a couple of) hours?\b|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty|fifty)(?:[- ]\w+)? minutes?\b/i;
const CLOCK_TIME = /\b\d{1,2}:\d{2}\b|\b\d{1,2} ?[ap]\.?m\b/i;
const ARRIVAL = /\b(?:be there|arriv\w*|reach(?:es|ing)? you|eta|deliver(?:y|ies)?|be delivered|with you)\b/i;

const near = (value: number, known: number[], abs: number, rel: number) => known.some((k) => Math.abs(k - value) <= Math.max(abs, k * rel));

export function validateAnswer(answer: string, f: VerifiedFacts) {
  const issues: string[] = [];
  const statuses = f.status ? [f.status] : f.listed_statuses ?? [];
  const claimStatus = (claim: string, trueIn: string[]) => {
    if (!statuses.length) issues.push(`claims ${claim} but there is no verified status`);
    else if (!statuses.some((s) => trueIn.includes(s))) issues.push(`claims ${claim} but the verified status is ${statuses.join(', ')}`);
  };

  // "7:45 PM. " style text and decimals must survive the split, so clauses end only at punctuation + space.
  for (const c of clausesOf(answer)) {
    for (const [claim, pattern, trueIn] of STATUS_CLAIMS) if (claims(c, pattern)) claimStatus(claim, trueIn);
    const word = STATUS_WORD.exec(c)?.[1]?.toUpperCase().replace(' ', '_').replace('CANCELED', 'CANCELLED');
    if (word && claims(c, STATUS_WORD)) claimStatus(`status ${word}`, [word]);

    const denied = DENIED.exec(c);
    if (denied && !/\b(?:if|once|when|until|unless|can|could)\b/i.test(c.slice(0, denied.index))) {
      const what = denied[1]!.toLowerCase();
      if (/\bpayment\b/i.test(c)) {
        if (/received|confirmed/.test(what) && f.payment_status === 'PAID') issues.push('says the payment is missing but payment_status is PAID');
      } else if (!/\b(?:rider|driver|courier)\b/i.test(c) && f.status && DENIED_WHILE_TRUE[what]?.includes(f.status)) {
        issues.push(`says it is not ${what} but the verified status is ${f.status}`);
      }
    }
    if (f.rider_assigned && NO_RIDER.test(c)) issues.push('says no rider is assigned but one is');

    if (claims(c, UNVERIFIED_CAUSE)) issues.push(`gives a cause no tool reported: "${UNVERIFIED_CAUSE.exec(c)![0]}"`);
    if (claims(c, RIDER_ASSIGNED) && !f.rider_assigned) issues.push('says a rider is assigned but no assigned rider is verified');

    if (claims(c, PAID) && f.payment_status !== 'PAID' && f.payment_status !== 'REFUNDED') issues.push(`claims the payment succeeded but payment_status is ${f.payment_status ?? 'not verified'}`);
    if (claims(c, REFUNDED) && f.payment_status !== 'REFUNDED') issues.push(`claims a refund but payment_status is ${f.payment_status ?? 'not verified'}`);

    for (const m of c.matchAll(/(\d+(?:\.\d+)?)\s*(km|kilomet(?:er|re)s?|m|met(?:er|re)s?)\b/gi)) {
      const metres = Number(m[1]) * (/^k/i.test(m[2]!) ? 1000 : 1);
      if (!near(metres, f.distances_m ?? [], 100, 0.15)) issues.push(`states a distance no tool reported: ${m[0]}`);
    }

    for (const d of durations(c)) {
      const past = /^\s*(?:ago|old)\b/i.test(d.after) || f.status === 'DELIVERED'
        || (!ARRIVAL.test(c) && (/\b(?:for|after|of|took|taken|over)\s*(?:about|around|over|more than|approximately)?\s*[~(]?$/i.test(d.before) || /\b(?:prep\w*|kitchen|threshold)\b/i.test(c)));
      if (past) {
        if (!near(d.lo, f.elapsed_min ?? [], 1.5, 0.15)) issues.push(`states ${d.text} but no tool reported that duration`);
      } else if (f.eta_minutes == null) issues.push(`states ${d.text} but there is no verified ETA`);
      else {
        const tolerance = Math.max(3, f.eta_minutes * 0.3);
        if (d.hi - d.lo > 15 || f.eta_minutes < d.lo - tolerance || f.eta_minutes > d.hi + tolerance) issues.push(`states ${d.text} but the verified ETA is ${f.eta_minutes} min`);
      }
    }
    if (SPELLED_TIME.test(c)) issues.push('spells out a time, which cannot be checked');
    if (CLOCK_TIME.test(c) && ARRIVAL.test(c)) issues.push('gives an arrival clock time; only minutes are verified');
  }

  const name = RIDER_NAME.exec(answer)?.[1];
  if (name && !f.rider_name?.split(' ').includes(name)) issues.push(`names a rider (${name}) that no tool returned`);
  return { passed: issues.length === 0, issues };
}

/** What only the server may speak about: orders and people on the way, money, promises, and ways to reach someone. */
const SERVER_ONLY = /\b(?:orders?|ordered|riders?|drivers?|couriers?|deliver\w*|parcels?|packages?|kitchen|arriv\w*|on (?:the|its|their) way|refund\w*|vouchers?|coupons?|discounts?|compensat\w*|credits?|offers?|free|cost\w*|price\w*|charge\w*|pa(?:y|id|yment)\w*|rs|rupees?|inr|call|e-?mail|whatsapp)\b|\b(?:your|the) (?:food|meal|dish)\b|[₹$€£@]|\d[\d\s-]{6,}\d|https?:|www\.|\b[\w-]+\.(?:com|in|org|net|io|app|dev)\b/i;
/** Whether the model's own words may be shown: general talk that says nothing the tools would have to back up. */
export function isGeneralTalk(text: string) {
  return text.length > 0 && text.length <= 600 && !SERVER_ONLY.test(text) && validateAnswer(text, {}).passed;
}

/** The facts shown to the caller, copied from tool results and never from model text. */
export function collectFacts(trace: ToolTrace[]) {
  const f: Record<string, any> = {};
  for (const t of trace) {
    const r = t.result as any;
    if (!r || r.error) continue;
    if (r.status && !f.status) f.status = r.status;
    if (r.payment_status) f.payment_status = r.payment_status;
    if ('eta_minutes' in r) { f.eta_minutes = r.eta_minutes; f.eta_at = r.eta_at; f.eta_confidence = r.confidence; }
    if (r.category) { f.delay_category = r.category; f.delay_evidence = r.evidence; }
    if ('rider_assigned' in r) { f.rider_assigned = r.rider_assigned; f.rider_distance_m = r.distance_to_customer_m ?? null; f.rider_location_age_s = r.location_age_s ?? null; }
    if ('can_cancel' in r) f.can_cancel = r.can_cancel;
    if (r.rider_name !== undefined && f.rider_name === undefined) f.rider_name = r.rider_name;
  }
  return f;
}

/** Everything an answer may state: the facts plus supporting numbers found anywhere in the tool results. */
export function verifiedFacts(trace: ToolTrace[]): VerifiedFacts {
  const f = collectFacts(trace);
  const out: VerifiedFacts = { ...f, distances_m: [], elapsed_min: [], listed_statuses: [] };
  for (const { result } of trace) {
    const r = result as any;
    if (!r || r.error) continue;
    if (r.assigned_at || r.rider_name || /^TO_/.test(r.stage ?? '')) out.rider_assigned = true;
    for (const o of r.orders ?? []) out.listed_statuses!.push(o.status);
    for (const [k, v] of Object.entries(r)) if (typeof v === 'number' && k.endsWith('_m')) out.distances_m!.push(v);
    for (const text of [r.note, ...(r.evidence ?? [])]) if (typeof text === 'string') out.elapsed_min!.push(...durations(text).flatMap((d) => [d.lo, d.hi]));
  }
  return out;
}
