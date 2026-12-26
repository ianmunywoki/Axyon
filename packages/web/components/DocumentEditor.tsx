'use client';

import { applyRate, chargesVat, foreignLine, rulesFor, startingVat, sumForeign, vatRate, type VatCode } from '@axyon/ledger';
import { BookmarkPlus, ChevronDown, Plus, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { ClientPicker } from '@/components/ClientPicker';
import { Modal } from '@/components/Crm';
import { ErrorNote } from '@/components/ErrorNote';
import { RateForm } from '@/components/RateForm';
import { GoodsOnLine } from '@/components/GoodsOnLine';
import { MileageToBill } from '@/components/MileageToBill';
import { RepeatFields, repeatBody, repeatProblem, startRepeat, type Repeat } from '@/components/RepeatFields';
import { InvoiceDocument, type DocData } from '@/components/InvoiceDocument';
import { useCompany } from '@/components/Shell';
import { api, ApiError, signInRedirect, type CatalogueItem, type ClientSummary, type InvoiceDetail, type RecurringDraft } from '@/lib/api';
import { goodsDetail, mileageWords, type GoodsInfo, type TripLine } from '@/lib/goods';
import { DIVISIONS, REVENUE_ACCOUNTS, TERMS, vatOptions } from '@/lib/labels';
import { type Currency, rateOn, type RateRow } from '@/lib/currencies';
import { rateWords } from '@/lib/dollars';
import { addDaysIso, formatDate, formatMoney, moneyDigits, parseMoney, todayIso } from '@/lib/money';
import { useApi } from '@/lib/useApi';
import { useDocAssets } from '@/lib/useDocAssets';
import { hours as fmtHours, type TimeBill } from '@/lib/projects';
import { PageSkeleton } from '@/components/Skeleton';

interface Line {
  key: number;
  description: string;
  quantity: string;
  rate: string;
  vat: VatCode;
  account: string;
  division: string;
  more: boolean;
  /** The goods item picked from the list: issuing the invoice takes it out of stock. */
  itemId?: string;
  /** Where the goods leave from (the main location until chosen) and their serial numbers. */
  place?: string;
  serials?: string[];
  /** The trips this line charges for: its quantity and price are theirs. */
  tripIds?: string[];
}

interface Draft {
  clientId: string | null;
  issueDate: string;
  terms: number | 'custom';
  dueDate: string;
  poNumber: string;
  notes: string;
  currency?: 'USD';
  lines: Omit<Line, 'key' | 'more'>[];
}

let nextKey = 1;
const blankLine = (vat: VatCode, division = ''): Line => ({ key: nextKey++, description: '', quantity: '1', rate: '', vat, account: '4000', division, more: false });
const parseQty = (s: string) => {
  const n = Number(s.replace(/,/g, '').trim());
  return Number.isFinite(n) && n > 0 && Math.round(n * 100) === n * 100 ? n : null;
};
const draftKey = (companyId: string, kind: EditorKind) => `axyon.draft.${kind}.${companyId}`;

export type EditorKind = 'invoice' | 'quote';
const VALIDITY = [
  { value: 14, label: '14 days' },
  { value: 30, label: '30 days' },
  { value: 60, label: '60 days' },
  { value: 90, label: '90 days' },
];

/** The invoice and quote editor: the same lines, VAT and live preview; a quote has a validity instead of terms. */
export function DocumentEditor({ kind }: { kind: EditorKind }) {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Editor kind={kind} />
    </Suspense>
  );
}

function Editor({ kind }: { kind: EditorKind }) {
  const isQuote = kind === 'quote';
  const word = isQuote ? 'quote' : 'invoice';
  const listHref = (companyId: string) => `/c/${companyId}/${isQuote ? 'quotes' : 'invoices'}`;
  const { companyId } = useParams<{ companyId: string }>();
  const params = useSearchParams();
  const router = useRouter();
  const { look, logoUrl, can, vatRegistered } = useCompany();
  // A company that isn't registered for VAT adds none, whatever the service, copy or draft a line came from says.
  const vatFor = (vat: VatCode): VatCode => (!vatRegistered && chargesVat(vat) ? startingVat(false) : vat);
  const newLine = (division = '') => blankLine(startingVat(vatRegistered), division);
  const { company, letterhead } = useDocAssets(companyId);

  const [client, setClient] = useState<ClientSummary | null>(null);
  const [issueDate, setIssueDate] = useState(todayIso());
  const [terms, setTerms] = useState<number | 'custom'>(isQuote ? 30 : 30);
  const [customDue, setCustomDue] = useState(addDaysIso(todayIso(), 30));
  const [poNumber, setPoNumber] = useState('');
  const [notes, setNotes] = useState('');
  const [lines, setLines] = useState<Line[]>([newLine()]);
  const [catalogue, setCatalogue] = useState<CatalogueItem[]>([]);
  const [number, setNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState(false);
  // A quote started from a won deal (?deal=): the client is the deal's and the quote is linked to it.
  const [deal, setDeal] = useState<{ id: string; title: string } | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  // An invoice for time from a project (?timeBill=): its draft holds the time until this is issued.
  const [timeBill, setTimeBill] = useState<TimeBill | null>(null);
  const timeBillId = isQuote ? null : params.get('timeBill');
  const ready = useRef(false);
  // Where each item on the invoice is, and the serial numbers there: asked for once an item.
  const [goods, setGoods] = useState<Record<string, GoodsInfo>>({});
  const asked = useRef(new Set<string>());
  // Invoices only: a draft made by a recurring schedule, to check and issue (?draft=), or a schedule
  // being set up (?repeat=1, or the tick below) instead of a one-off invoice.
  const recurringDraftId = isQuote ? null : params.get('draft');
  const [repeat, setRepeat] = useState<Repeat | null>(!isQuote && !recurringDraftId && params.get('repeat') ? startRepeat(todayIso()) : null);
  // Kept on this device only for a new invoice of its own: not for a recurring draft, a schedule or billed time.
  const keepLocal = !recurringDraftId && !repeat && !timeBillId;
  // Dollars: offered only where the company has them on, and never for time, whose rates are in shillings.
  const [currency, setCurrency] = useState<'KES' | 'USD'>('KES');
  const inUsd = currency === 'USD';
  const { data: currencies, reload: reloadUsd } = useApi<{ items: Currency[] }>(can('invoices:create') ? `/v1/companies/${companyId}/currencies` : null);
  const usd = currencies?.items[0]?.on ? currencies.items[0] : undefined;
  const { data: rates, reload: reloadRates } = useApi<{ items: RateRow[] }>(usd ? `/v1/companies/${companyId}/currencies/USD/rates` : null);
  const [enteringRate, setEnteringRate] = useState(false);
  const today = todayIso();
  // An invoice takes its own day's rate. A quote's is only for your lists: its invoice takes its day's.
  const rateDay = isQuote && issueDate > today ? today : issueDate;
  const rate = inUsd && !repeat && rates ? rateOn(rates.items, rateDay) : null;
  const price = (cents: number) => (cents / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const dueDate = terms === 'custom' ? customDue : addDaysIso(issueDate, terms);
  const update = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  useEffect(() => {
    api<CatalogueItem[]>(`/v1/companies/${companyId}/catalogue`).then(setCatalogue).catch(() => undefined);
  }, [companyId]);

  useEffect(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(issueDate)) return;
    api<{ number: string }>(`/v1/companies/${companyId}/${isQuote ? 'quotes' : 'invoices'}/next-number?issueDate=${issueDate}`).then((r) => setNumber(r.number)).catch(() => undefined);
  }, [companyId, issueDate, isQuote]);

  // Start from: a client (?client=), an invoice to copy (?from=), or this device's unfinished draft.
  useEffect(() => {
    const fromClient = params.get('client');
    const from = params.get('from');
    const loadClient = (id: string) =>
      api<ClientSummary[]>(`/v1/companies/${companyId}/clients`).then((all) => all.find((c) => c.id === id) ?? null);

    const fromDeal = isQuote ? params.get('deal') : null;
    (async () => {
      if (fromDeal) {
        const d = await api<{ dealId: string; clientId: string; lines: { description: string; quantity: number; rate: number; vat: VatCode; division?: string }[] }>(
          `/v1/companies/${companyId}/crm/deals/${encodeURIComponent(fromDeal)}/quote-draft`,
        ).catch((err) => {
          setError(err instanceof ApiError ? err.message : 'The deal could not be loaded.');
          return null;
        });
        if (d) {
          setDeal({ id: d.dealId, title: d.lines[0]?.description ?? '' });
          setClient(await loadClient(d.clientId));
          setLines(d.lines.map((l) => ({
            ...newLine(l.division ?? ''),
            description: l.description,
            quantity: String(l.quantity),
            rate: (l.rate / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            vat: vatFor(l.vat),
          })));
        }
        // Not kept as this device's draft: a quote for a deal is finished from the deal.
        return;
      }
      if (timeBillId) {
        const bill = await api<TimeBill>(`/v1/companies/${companyId}/time-bills/${encodeURIComponent(timeBillId)}`).catch(() => null);
        if (!bill || bill.status !== 'draft') {
          setError('This draft invoice is no longer there. Its time may already be on an invoice, or the draft was deleted.');
        } else {
          setTimeBill(bill);
          const c = await loadClient(bill.clientId);
          if (c) choose(c);
          setLines(bill.lines.map((l) => ({
            key: nextKey++,
            description: l.description,
            quantity: String(l.quantity),
            rate: (l.rate / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            vat: vatFor(l.vat),
            account: l.account,
            division: l.division ?? '',
            more: false,
          })));
        }
      } else if (recurringDraftId) {
        const d = await api<RecurringDraft>(`/v1/companies/${companyId}/recurring-drafts/${recurringDraftId}`).catch(() => null);
        if (!d) setError('This draft could not be found.');
        else {
          setClient(await loadClient(d.clientId));
          setIssueDate(d.date);
          setTerms(TERMS.some((t) => t.value === d.termsDays) ? d.termsDays : 'custom');
          setCustomDue(addDaysIso(d.date, d.termsDays));
          setPoNumber(d.poNumber ?? '');
          setNotes(d.notes ?? '');
          setCurrency(d.currency ?? 'KES');
          setLines(d.lines.map((l) => ({
            key: nextKey++,
            description: l.description,
            quantity: String(l.quantity ?? 1),
            rate: price(l.fx ? l.fx.rate ?? l.fx.net : l.rate ?? l.net),
            vat: vatFor(l.vat),
            account: l.revenueAccount,
            division: l.dimensions?.division ?? '',
            more: false,
            ...(l.itemId ? { itemId: l.itemId } : {}),
          })));
        }
      } else if (from) {
        const inv = await api<InvoiceDetail>(`/v1/companies/${companyId}/${params.get('fromQuote') ? 'quotes' : 'invoices'}/${from}`).catch(() => null);
        if (inv) {
          if (inv.clientDetails) setClient(await loadClient(inv.clientDetails.id));
          setNotes(inv.notes ?? '');
          // In its own currency: a dollar line's shillings are never read as its price.
          setCurrency(inv.currency ?? 'KES');
          setLines(inv.lines.map((l) => ({
            key: nextKey++,
            description: l.description,
            quantity: String(l.quantity ?? 1),
            rate: price(l.fx ? l.fx.rate ?? l.fx.net : l.rate ?? l.net),
            vat: vatFor(l.vat),
            account: l.revenueAccount,
            division: l.dimensions?.division ?? '',
            more: false,
            ...(l.itemId ? { itemId: l.itemId } : {}),
          })));
        }
      } else if (fromClient) {
        const c = await loadClient(fromClient);
        if (c) choose(c);
      } else {
        try {
          const raw = localStorage.getItem(draftKey(companyId, kind));
          if (raw) {
            const d = JSON.parse(raw) as Draft;
            if (d.clientId) setClient(await loadClient(d.clientId));
            setIssueDate(d.issueDate);
            setTerms(d.terms);
            setCustomDue(d.dueDate);
            setPoNumber(d.poNumber);
            setNotes(d.notes);
            setCurrency(d.currency === 'USD' ? 'USD' : 'KES');
            if (d.lines?.length) setLines(d.lines.map((l) => ({ ...l, vat: vatFor(l.vat), key: nextKey++, more: false })));
            setRestored(true);
          }
        } catch {
          /* a damaged draft is simply ignored */
        }
      }
      ready.current = true;
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  // Keep an unfinished invoice on this device only, so a closed tab loses nothing. Cleared on issue and on sign-out.
  useEffect(() => {
    if (!ready.current || !keepLocal) return;
    const t = setTimeout(() => {
      const empty = !client && lines.every((l) => !l.description && !l.rate);
      try {
        if (empty) localStorage.removeItem(draftKey(companyId, kind));
        else {
          const d: Draft = { clientId: client?.id ?? null, issueDate, terms, dueDate: customDue, poNumber, notes, ...(inUsd ? { currency: 'USD' as const } : {}), lines: lines.map(({ key: _k, more: _m, ...l }) => l) };
          localStorage.setItem(draftKey(companyId, kind), JSON.stringify(d));
        }
      } catch {
        /* storage full or blocked: drafts are a convenience only */
      }
    }, 400);
    return () => clearTimeout(t);
  }, [companyId, client, issueDate, terms, customDue, poNumber, notes, lines, keepLocal, inUsd]);

  useEffect(() => {
    if (isQuote) return;
    for (const l of lines) {
      if (!l.itemId || asked.current.has(l.itemId)) continue;
      const item = l.itemId;
      asked.current.add(item);
      api<GoodsInfo>(`/v1/companies/${companyId}/invoices/goods?item=${encodeURIComponent(item)}`).then((g) => setGoods((all) => ({ ...all, [item]: g }))).catch(() => asked.current.delete(item));
    }
  }, [companyId, isQuote, lines]);
  /** The goods on a line, if it sells any from stock: a schedule only says what will be sold. */
  const goodsOf = (l: Line) => (repeat || !l.itemId || !goods[l.itemId]?.stocked ? null : goods[l.itemId]!);
  const placeOf = (l: Line, g: GoodsInfo) => g.places.find((p) => p.id === l.place) ?? g.places[0];

  function addMileage(t: TripLine) {
    const line: Line = {
      ...newLine(client?.defaultDivision ?? ''), description: mileageWords(t), quantity: String(t.km),
      rate: (t.rate / 100).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), account: '4020', tripIds: t.trips.map((x) => x.id),
    };
    // In place of an empty first line, if that is all there is.
    setLines((ls) => [...ls.filter((l) => l.description.trim() || l.rate), line]);
  }

  function choose(c: ClientSummary | null) {
    // Trips belong to their client: another one's don't stay on the invoice.
    if (client && c?.id !== client.id) setLines((ls) => (ls.some((l) => l.tripIds) ? (ls.filter((l) => !l.tripIds).length ? ls.filter((l) => !l.tripIds) : [newLine()]) : ls));
    setClient(c);
    if (c && !isQuote) {
      setTerms(TERMS.some((t) => t.value === c.paymentTermsDays) ? c.paymentTermsDays : 'custom');
      if (!TERMS.some((t) => t.value === c.paymentTermsDays)) setCustomDue(addDaysIso(issueDate, c.paymentTermsDays));
    }
    // Start in the client's own currency, while no price has been typed.
    if (c && usd && !deal && !timeBillId && !recurringDraftId && lines.every((l) => !l.rate.trim())) setCurrency(c.defaultCurrency ?? 'KES');
    if (c) {
      if (c.defaultDivision) setLines((ls) => ls.map((l) => (l.division ? l : { ...l, division: c.defaultDivision! })));
    }
  }

  function discardDraft() {
    try {
      localStorage.removeItem(draftKey(companyId, kind));
    } catch {
      /* ignore */
    }
    setClient(null);
    setPoNumber('');
    setNotes('');
    setCurrency('KES');
    setLines([newLine()]);
    setRestored(false);
  }

  /** A price means something else in another currency, so prices are typed again. */
  function switchCurrency(to: 'KES' | 'USD') {
    if (to === currency) return;
    setCurrency(to);
    setLines((ls) => ls.filter((l) => !(to === 'USD' && l.tripIds)).map((l) => ({ ...l, rate: '' })).concat(ls.every((l) => to === 'USD' && l.tripIds) ? [newLine()] : []));
  }

  function applyItem(key: number, item: CatalogueItem) {
    update(key, {
      description: item.description ? `${item.name}\n${item.description}` : item.name,
      // The list's prices are shillings: in dollars, the price is typed.
      ...(inUsd ? {} : { rate: price(item.unitPrice) }),
      vat: vatFor(item.vat),
      account: item.revenueAccount,
      ...(item.division ? { division: item.division } : {}),
      // Goods keep their link to the item, so stock follows the invoice. Services need none.
      itemId: item.kind && item.kind !== 'service' ? item.id : undefined,
      place: undefined,
      serials: undefined,
    });
  }

  async function saveToCatalogue(l: Line) {
    const price = parseMoney(l.rate);
    if (!l.description.trim() || price === null) return;
    try {
      const item = await api<CatalogueItem>(`/v1/companies/${companyId}/catalogue`, {
        method: 'POST',
        body: { name: l.description.split('\n')[0]!.trim().slice(0, 200), unitPrice: price, vat: l.vat, revenueAccount: l.account, division: l.division || null },
      });
      setCatalogue((c) => [...c, item].sort((a, b) => a.name.localeCompare(b.name)));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save to your services list.');
    }
  }

  // The same VAT maths and rule pack as the server, so the totals match what gets posted.
  const calc = useMemo(() => {
    let pack;
    try {
      pack = rulesFor(issueDate);
    } catch {
      return null;
    }
    let net = 0;
    let vat = 0;
    const docLines = lines.map((l) => {
      const q = parseQty(l.quantity) ?? 0;
      const rate = parseMoney(l.rate) ?? 0;
      const lineNet = Math.round(q * rate);
      net += lineNet;
      vat += applyRate(lineNet, vatRate(pack, l.vat));
      const g = l.itemId && !repeat ? goods[l.itemId] : undefined;
      const from = g?.stocked ? g.places.find((p) => p.id === l.place) ?? g.places[0] : undefined;
      const detail = g && from ? goodsDetail(g.print, { serials: l.serials, location: from.name }) : undefined;
      return { description: l.description, quantity: q || 1, rate, net: lineNet, vat: l.vat, ...(detail ? { detail } : {}) };
    });
    const wht = client?.withholdsIncomeTax ? applyRate(net, pack.withholdingIncomeTax.professionalResident) : 0;
    const whvat = client?.withholdsVat && vat > 0 ? applyRate(net, pack.withholdingVat) : 0;
    return { net, vat, gross: net + vat, docLines, wht, whvat };
  }, [lines, issueDate, client, goods, repeat]);

  // The shillings the books will get: each line's dollars at the rate, by the server's own arithmetic.
  const shillings = useMemo(() => {
    if (!calc || !rate) return null;
    try {
      const t = sumForeign(calc.docLines.map((l) => foreignLine(l.net, l.vat, rate.rate, rulesFor(issueDate))));
      return { net: t.net, vat: t.vat, gross: t.net + t.vat };
    } catch {
      return null;
    }
  }, [calc, rate, issueDate]);

  // A client chosen before the currencies had loaded still starts in their own.
  useEffect(() => {
    if (usd && client?.defaultCurrency && !params.get('from') && !restored && !deal && !timeBillId && !recurringDraftId && lines.every((l) => !l.rate.trim())) setCurrency(client.defaultCurrency);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usd?.currency]);

  const doc: DocData | null = calc && {
    kind,
    number: number || '—',
    issueDate,
    dueDate,
    termsDays: terms === 'custom' ? null : terms,
    poNumber: poNumber.trim() || null,
    client,
    lines: calc.docLines,
    net: calc.net,
    vat: calc.vat,
    gross: calc.gross,
    notes: notes.trim() || null,
    ...(inUsd ? { currency: 'USD' as const } : {}),
    ...(inUsd && !isQuote && rate && shillings ? { tax: { ...shillings, rate: rate.rate, day: rate.date, centralBank: rate.source === 'cbk' } } : {}),
  };

  const problems = [
    !client && `Choose who the ${word} is for.`,
    inUsd && !usd && currencies && 'US dollars are off. The company’s owner switches them on in Settings › Currencies.',
    inUsd && !isQuote && !repeat && issueDate > today && 'An invoice in dollars is dated today or earlier: a day to come has no exchange rate yet.',
    inUsd && !repeat && rates && !rate && `There is no exchange rate for ${formatDate(rateDay)}. Enter it first.`,
    ...lines.map((l, i) => {
      if (!l.description.trim()) return `Line ${i + 1} needs a description.`;
      if (parseQty(l.quantity) === null) return `Line ${i + 1}: the quantity must be above zero.`;
      if (parseMoney(l.rate) === null) return `Line ${i + 1} needs a price, for example 45,000.`;
      if (repeat && l.tripIds) return `Line ${i + 1} charges for trips already made, so it can’t repeat. Take it off, or issue one invoice.`;
      const g = goodsOf(l);
      if (g?.trackSerials && (l.serials?.length ?? 0) !== parseQty(l.quantity)) return `Line ${i + 1}: choose ${parseQty(l.quantity)} serial ${parseQty(l.quantity) === 1 ? 'number' : 'numbers'}, one for each sold.`;
      return false;
    }),
    terms === 'custom' && customDue < issueDate && (isQuote ? 'The quote cannot expire before its date.' : 'The due date is before the issue date.'),
    repeat && repeatProblem(repeat),
  ].filter(Boolean) as string[];

  /** Where the line's goods leave from, and which ones, for the API. */
  const goodsBody = (l: Line) => {
    const g = isQuote ? null : goodsOf(l);
    const from = g ? placeOf(l, g) : undefined;
    return from ? { stockLocationId: from.id, ...(g!.trackSerials ? { serials: l.serials ?? [] } : {}) } : {};
  };

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (problems.length) return setError(problems[0]!);
    setBusy(true);
    setError(null);
    const cleanLines = lines.map((l) => ({
      description: l.description.trim(),
      quantity: parseQty(l.quantity),
      rate: parseMoney(l.rate),
      vat: l.vat,
      account: l.account,
      ...(l.division ? { division: l.division } : {}),
      ...(l.itemId ? { itemId: l.itemId } : {}),
      ...goodsBody(l),
      ...(l.tripIds ? { tripIds: l.tripIds } : {}),
    }));
    if (repeat) {
      try {
        const termsDays = terms === 'custom' ? Math.max(0, Math.round((Date.parse(customDue) - Date.parse(issueDate)) / 86_400_000)) : terms;
        const s = await api<{ id: string }>(`/v1/companies/${companyId}/recurring-invoices`, {
          method: 'POST',
          body: { clientId: client!.id, termsDays, poNumber: poNumber.trim() || null, notes: notes.trim() || null, lines: cleanLines, ...(inUsd ? { currency } : {}), ...repeatBody(repeat), ...(params.get('from') && !params.get('fromQuote') ? { fromInvoiceId: params.get('from') } : {}) },
        });
        router.push(`/c/${companyId}/recurring/${s.id}?saved=1`);
      } catch (err) {
        const to = signInRedirect(err);
        if (to) return router.replace(to);
        setError(err instanceof ApiError ? err.message : 'The schedule could not be saved.');
        setBusy(false);
      }
      return;
    }
    try {
      const created = await api<{ id: string }>(deal ? `/v1/companies/${companyId}/crm/deals/${deal.id}/quote` : timeBill ? `/v1/companies/${companyId}/time-bills/${timeBill.id}/invoice` : recurringDraftId ? `/v1/companies/${companyId}/recurring-drafts/${recurringDraftId}/issue` : `/v1/companies/${companyId}/${isQuote ? 'quotes' : 'invoices'}`, {
        method: 'POST',
        body: {
          clientId: client!.id,
          issueDate,
          ...(isQuote
            ? terms === 'custom' ? { expiryDate: customDue } : { validDays: terms }
            : terms === 'custom' ? { dueDate: customDue } : { termsDays: terms }),
          poNumber: poNumber.trim() || null,
          notes: notes.trim() || null,
          ...(inUsd ? { currency, seenRateId: rate?.id ?? null } : {}),
          // Time billed from a project is tagged with the project's code.
          lines: timeBill ? cleanLines.map((l) => ({ ...l, project: timeBill.projectCode })) : cleanLines,
        },
      });
      try {
        if (keepLocal) localStorage.removeItem(draftKey(companyId, kind));
      } catch {
        /* ignore */
      }
      router.push(`${listHref(companyId)}/${created.id}?issued=1`);
    } catch (err) {
      const to = signInRedirect(err);
      if (to) return router.replace(to);
      setError(err instanceof ApiError ? err.message : `The ${word} could not be created.`);
      // Another rate came into force meanwhile: show it, and let the person look before sending again.
      if (err instanceof ApiError && err.code === 'RATE_CHANGED') reloadRates();
      setBusy(false);
    }
  }

  const letterheadDoc = look.documentStyle === 'letterhead' && letterhead ? { id: letterhead.id, margins: letterhead.margins, hasNext: letterhead.hasNext } : null;

  return (
    <main className="editor">
      <form className="editor-form stack" onSubmit={onSubmit} style={{ gap: 22 }}>
        <div className="stack" style={{ gap: 4 }}>
          <Link href={listHref(companyId)} className="small">← {isQuote ? 'Quotes' : 'Invoices'}</Link>
          <div className="row-between">
            <h1 className="title">{recurringDraftId ? 'Check and issue' : repeat ? 'Repeating invoice' : `New ${word}`}</h1>
            {!repeat && <span className="code" aria-live="polite">{number}</span>}
          </div>
          {restored && (
            <div className="small muted row" style={{ gap: 8 }}>
              Picked up where you left off on this device.
              <button type="button" className="link-btn small" onClick={discardDraft}>Start over</button>
            </div>
          )}
        </div>

        <ErrorNote message={error} />
        {recurringDraftId && <p className="small muted" style={{ marginTop: -8 }}>Made by a repeating invoice. Check it, change anything that needs changing, then issue it.</p>}

        <section className="stack" style={{ gap: 14 }}>
          {deal ? (
            <p className="small muted">For the won deal “{deal.title}”: the quote goes to the deal’s client and stays linked to the deal.</p>
          ) : null}
          {deal && client ? (
            <div className="input input-static" aria-label="Client">{client.name} <span className="code" style={{ marginLeft: 8 }}>{client.code}</span></div>
          ) : timeBill ? (
            <div className="card stack" style={{ gap: 6 }}>
              <span className="small">
                For <b>{client?.name ?? '…'}</b>, from <b className="figure">{fmtHours(timeBill.hours)}</b> hours on {timeBill.projectName} ({timeBill.projectCode}).
                Issuing it marks that time as billed.
              </span>
              <span className="row small" style={{ gap: 12 }}>
                <Link href={`/c/${companyId}/projects/${timeBill.projectId}`}>Back to the project</Link>
                <button type="button" className="link-btn small" onClick={async () => {
                  try {
                    await api(`/v1/companies/${companyId}/time-bills/${timeBill.id}`, { method: 'DELETE' });
                    router.push(`/c/${companyId}/projects/${timeBill.projectId}`);
                  } catch (err) {
                    setError(err instanceof ApiError ? err.message : 'The draft could not be deleted.');
                  }
                }}>Delete the draft and release the time</button>
              </span>
            </div>
          ) : (
            <ClientPicker companyId={companyId} value={client} onChange={choose} canCreate={can('clients:create')} />
          )}
        </section>

        <section className="editor-meta">
          {!repeat && (
            <div className="field">
              <label htmlFor="issueDate">{isQuote ? 'Quote date' : 'Issue date'}</label>
              <input id="issueDate" type="date" className="input" value={issueDate} required onChange={(e) => setIssueDate(e.target.value)} />
            </div>
          )}
          <div className="field">
            <label htmlFor="terms">{isQuote ? 'Valid for' : 'Terms'}</label>
            <select id="terms" className="select" value={String(terms)} onChange={(e) => setTerms(e.target.value === 'custom' ? 'custom' : Number(e.target.value))}>
              {(isQuote ? VALIDITY : TERMS).map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              <option value="custom">Pick a date</option>
            </select>
          </div>
          {!repeat && <div className="field">
            <label htmlFor="dueDate">{isQuote ? 'Valid until' : 'Due date'}</label>
            {terms === 'custom' ? (
              <input id="dueDate" type="date" className="input" value={customDue} min={issueDate} onChange={(e) => setCustomDue(e.target.value)} />
            ) : (
              <output id="dueDate" className="input input-static">{new Date(`${dueDate}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })}</output>
            )}
          </div>}
          {/* A quote, a draft and billed time keep the currency they came in. */}
          {(usd || inUsd) && !timeBill && !recurringDraftId && (
            <div className="field">
              <label htmlFor="currency">Currency</label>
              <select id="currency" className="select" value={currency} onChange={(e) => switchCurrency(e.target.value as 'KES' | 'USD')}>
                <option value="KES">Kenya shillings</option>
                <option value="USD">US dollars</option>
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="po">Client PO / LPO</label>
            <input id="po" className="input" value={poNumber} onChange={(e) => setPoNumber(e.target.value)} maxLength={60} placeholder="Optional" />
          </div>
        </section>

        {!isQuote && !recurringDraftId && can('invoices:create') && (
          <RepeatFields value={repeat} onChange={setRepeat} today={todayIso()} />
        )}

        <section className="stack" style={{ gap: 10 }} aria-labelledby="lines-h">
          <div className="row-between">
            <h2 id="lines-h" className="heading">{isQuote ? 'What you’re offering' : 'What you’re billing'}</h2>
            <Link className="small" href={`/c/${companyId}/invoices/services`}>Services list</Link>
          </div>
          <div className="line-head" aria-hidden>
            <span>Description</span><span className="num">Qty</span><span className="num">Price ({currency})</span><span className="num">Amount</span><span />
          </div>
          {lines.map((l, i) => {
            const lineNet = Math.round((parseQty(l.quantity) ?? 0) * (parseMoney(l.rate) ?? 0));
            const known = catalogue.some((c) => c.name.toLowerCase() === l.description.split('\n')[0]!.trim().toLowerCase());
            return (
              <div className="line-card" key={l.key}>
                <div className="line-main">
                  <ServiceInput
                    id={`desc-${l.key}`}
                    label={`Line ${i + 1} description`}
                    value={l.description}
                    catalogue={catalogue}
                    onChange={(v) => update(l.key, {
                      description: v,
                      // Typed over with something else: no longer that item.
                      ...(l.itemId && !catalogue.some((c) => c.id === l.itemId && v.trim().toLowerCase().startsWith(c.name.toLowerCase())) ? { itemId: undefined, place: undefined, serials: undefined } : {}),
                    })}
                    onPick={(item) => applyItem(l.key, item)}
                  />
                  <input aria-label={`Line ${i + 1} quantity`} className="input mono num" inputMode="decimal" value={l.quantity} readOnly={!!l.tripIds} title={l.tripIds && 'The trips’ kilometres'}
                    aria-invalid={parseQty(l.quantity) === null} onChange={(e) => update(l.key, { quantity: e.target.value })} />
                  <input aria-label={`Line ${i + 1} price before VAT`} className="input mono num" inputMode="decimal" placeholder="0.00" value={l.rate} readOnly={!!l.tripIds} title={l.tripIds && 'The rate a kilometre on the trips'}
                    aria-invalid={l.rate !== '' && parseMoney(l.rate) === null} onChange={(e) => update(l.key, { rate: e.target.value })} />
                  <span className="figure num line-amount">{moneyDigits(lineNet)}</span>
                  <button type="button" className="btn btn-ghost btn-icon" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1}
                    onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                    <Trash2 size={16} />
                  </button>
                </div>
                <div className="line-sub">
                  <select aria-label={`Line ${i + 1} VAT`} className="select select-sm" value={l.vat} onChange={(e) => update(l.key, { vat: e.target.value as VatCode })}>
                    {vatOptions(vatRegistered).map((o) => <option key={o.value} value={o.value}>{o.label === 'No VAT' ? o.label : `VAT ${o.label}`}</option>)}
                  </select>
                  <select aria-label={`Line ${i + 1} division`} className="select select-sm" value={l.division} onChange={(e) => update(l.key, { division: e.target.value })}>
                    <option value="">No division</option>
                    {DIVISIONS.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                  <button type="button" className="link-btn small" aria-expanded={l.more} onClick={() => update(l.key, { more: !l.more })}>
                    Revenue type <ChevronDown size={13} aria-hidden style={{ transform: l.more ? 'rotate(180deg)' : undefined, verticalAlign: -2 }} />
                  </button>
                  {l.more && (
                    <select aria-label={`Line ${i + 1} revenue type`} className="select select-sm" value={l.account} onChange={(e) => update(l.key, { account: e.target.value })}>
                      {REVENUE_ACCOUNTS.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
                    </select>
                  )}
                  {can('invoices:edit') && !inUsd && !known && !l.tripIds && l.description.trim() && parseMoney(l.rate) !== null && (
                    <button type="button" className="link-btn small" style={{ marginLeft: 'auto' }} onClick={() => saveToCatalogue(l)}>
                      <BookmarkPlus size={13} aria-hidden style={{ verticalAlign: -2 }} /> Save to services
                    </button>
                  )}
                </div>
                {l.tripIds && <p className="small muted" style={{ margin: 0 }}>For {l.tripIds.length} logged {l.tripIds.length === 1 ? 'trip' : 'trips'}: the distance and rate are theirs. Issuing the invoice marks them as billed.</p>}
                {goodsOf(l) && (
                  <GoodsOnLine n={i + 1} info={goodsOf(l)!} place={placeOf(l, goodsOf(l)!)?.id ?? ''} serials={l.serials ?? []} quantity={parseQty(l.quantity)} onChange={(patch) => update(l.key, patch)} />
                )}
              </div>
            );
          })}
          {!isQuote && !repeat && !inUsd && client && can('invoices:create') && can('assets:view') && (
            <MileageToBill companyId={companyId} clientId={client.id} used={new Set(lines.flatMap((l) => l.tripIds ?? []))} onAdd={addMileage} />
          )}
          <div>
            <button type="button" className="btn btn-sm" onClick={() => setLines((ls) => [...ls, newLine(client?.defaultDivision ?? '')])}>
              <Plus size={15} aria-hidden /> Add line
            </button>
          </div>
        </section>

        <section className="field">
          <label htmlFor="notes">Note to the client</label>
          <textarea id="notes" className="input textarea" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} placeholder={`Optional, printed on the ${word}`} />
        </section>

        {calc ? (
          <section className="editor-totals" aria-live="polite">
            <div className="totals-grid">
              <span className="muted">Subtotal</span><span className="figure">{formatMoney(calc.net, currency)}</span>
              <span className="muted">VAT</span><span className="figure">{formatMoney(calc.vat, currency)}</span>
              <span className="grand-l">Total</span><span className="figure grand-v">{formatMoney(calc.gross, currency)}</span>
            </div>
            {inUsd && repeat && <p className="small muted">Its shillings are worked out at the rate of the day each one is issued.</p>}
            {inUsd && !repeat && (
              <div className="fx-note" role="status">
                {rate && shillings
                  ? <span className="muted">At {rateWords(rate.rate)} ({rate.source === 'cbk' ? 'Central Bank' : rate.note}, {formatDate(rate.date)}) that is <b className="figure" style={{ color: 'var(--ink)' }}>{formatMoney(shillings.gross)}</b>{isQuote ? ' today. Its invoice takes the rate of its own day.' : ' in your books.'}</span>
                  : rates && <span style={{ color: 'var(--warning-ink)' }}>There is no exchange rate for {formatDate(rateDay)} or the five days before it.</span>}
                {rates && !rate && usd?.can.type && <button type="button" className="btn btn-sm" onClick={() => setEnteringRate(true)}>Enter the rate</button>}
                {rates && !rate && !(rateDay === today || usd?.can.correct) && !isQuote && <button type="button" className="btn btn-sm" onClick={() => setIssueDate(today)}>Date it today</button>}
              </div>
            )}
            {inUsd && !isQuote && usd && !usd.paymentInstructions && (
              <p className="small" style={{ color: 'var(--warning-ink)' }}>It will say nothing on how to pay: no dollar account is given in {usd.can.change ? <Link href={`/c/${companyId}/settings/currencies`}>Settings › Currencies</Link> : 'Settings › Currencies'}. Your paybill is never printed on it.</p>
            )}
            {inUsd && !isQuote && <p className="small muted">A payment for it can’t be recorded in Axyon yet, and its tax line waits for an accountant’s answer.</p>}
            {!vatRegistered && (
              <p className="small muted">
                No VAT is added: Company details say you aren’t registered for it.{' '}
                {can('settings:edit') ? <Link href={`/c/${companyId}/settings/company`}>Change that if you are</Link> : 'Tell your company admin if you are.'}
              </p>
            )}
            {client && !inUsd && (calc.wht > 0 || calc.whvat > 0) && calc.gross > 0 && (
              <p className="receive">
                You’ll receive <b className="figure">{formatMoney(calc.gross - calc.wht - calc.whvat)}</b>: {client.name.replace(/ (Ltd|Limited|PLC)\.?$/i, '')} withholds{' '}
                {[calc.wht > 0 && `${formatMoney(calc.wht)} income tax`, calc.whvat > 0 && `${formatMoney(calc.whvat)} VAT`].filter(Boolean).join(' and ')}.
                {' '}Collect their certificate{calc.wht > 0 && calc.whvat > 0 ? 's' : ''}: it’s money you claim back from KRA.
              </p>
            )}
          </section>
        ) : (
          <p className="muted">No Kenyan tax rules cover this date yet, so the {word} can’t be made for it.</p>
        )}

        <div className="editor-actions">
          <button type="button" className="btn preview-toggle" onClick={() => setShowPreview((s) => !s)}>{showPreview ? 'Hide preview' : 'Preview'}</button>
          <Link className="btn" href={listHref(companyId)}>Cancel</Link>
          <button className="btn btn-primary" disabled={busy || !calc} title={problems[0] ?? undefined}>{busy ? (isQuote ? 'Creating…' : repeat ? 'Saving…' : 'Issuing…') : isQuote ? 'Create quote' : repeat ? 'Save schedule' : 'Issue invoice'}</button>
        </div>
        <p className="small muted" style={{ textAlign: 'right', marginTop: -10 }}>
          {isQuote ? 'A quote doesn’t touch your books. Once the client accepts, turn it into an invoice in one step.' : repeat ? 'Nothing is issued by itself. On each date a draft waits on Home for you to check and issue.' : 'Issuing posts it to your books. After that, corrections are made with a credit note, never by editing.'}
        </p>
      </form>
      {enteringRate && usd && (
        <Modal labelId="rate-title" title={`Exchange rate for ${formatDate(rateDay)}`} onClose={() => setEnteringRate(false)}>
          <RateForm path={`/v1/companies/${companyId}/currencies/USD/rates`} usd={usd} rates={rates?.items ?? []} day={rateDay} onSaved={async () => { reloadRates(); reloadUsd(); setEnteringRate(false); }} />
        </Modal>
      )}

      <aside className={`editor-preview${showPreview ? ' is-open' : ''}`} aria-label="Preview: what the client receives">
        <div className="small muted" style={{ marginBottom: 10 }}>
          Preview · {letterheadDoc ? 'on your letterhead' : 'Axyon design with your logo'}
        </div>
        {company && doc ? (
          <InvoiceDocument companyId={companyId} company={inUsd ? { ...company, paymentInstructions: usd?.paymentInstructions ?? null } : company} look={look} logoUrl={logoUrl} letterhead={letterheadDoc} doc={doc} scale="fit" />
        ) : (
          <div className="muted">Loading preview…</div>
        )}
      </aside>
    </main>
  );
}

/** Description with suggestions from the services list. Typing anything else is fine too. */
function ServiceInput({ id, label, value, catalogue, onChange, onPick }: {
  id: string;
  label: string;
  value: string;
  catalogue: CatalogueItem[];
  onChange: (v: string) => void;
  onPick: (item: CatalogueItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const first = value.split('\n')[0]!.trim().toLowerCase();
  const matches = catalogue.filter((c) => !first || c.name.toLowerCase().includes(first)).filter((c) => c.name.toLowerCase() !== first).slice(0, 6);
  const show = open && matches.length > 0;
  return (
    <div className="combo" style={{ gap: 0 }}>
      <textarea
        id={id}
        aria-label={label}
        role="combobox"
        aria-expanded={show}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        className="input textarea line-desc"
        rows={Math.min(4, value.split('\n').reduce((t, part) => t + Math.max(1, Math.ceil(part.length / 32)), 0))}
        value={value}
        placeholder="Type, or pick from your services"
        maxLength={500}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onKeyDown={(e) => {
          if (!show) return;
          if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, matches.length - 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
          if (e.key === 'Enter') { e.preventDefault(); onPick(matches[active]!); setOpen(false); }
          if (e.key === 'Escape') setOpen(false);
        }}
      />
      {show && (
        <ul id={`${id}-list`} role="listbox" className="combo-list">
          {matches.map((m, i) => (
            <li key={m.id} role="option" aria-selected={i === active} className="combo-option"
              onMouseDown={(e) => e.preventDefault()} onClick={() => { onPick(m); setOpen(false); }} onMouseEnter={() => setActive(i)}>
              <span style={{ flex: 1 }}>{m.name}{m.unit ? <span className="small muted"> · per {m.unit}</span> : null}</span>
              <span className="small figure muted">{formatMoney(m.unitPrice)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
