import type { Module } from './permissions.js';

// The fields a template may hold, and the starting templates. The list of fields is closed: the database
// keeps it too (doc_field_area, doc_templates; a test compares the two), and refuses any other.

/** The part of Axyon a field is read from. `company`: the company's own details, which every member sees. */
export type FieldArea = 'company' | 'clients' | 'invoices' | 'crm' | 'projects';
export type SourceArea = Exclude<FieldArea, 'company'>;
export interface Field { key: string; area: FieldArea; label: string; example: string }

const f = (area: FieldArea, rows: [string, string, string][]): Field[] => rows.map(([key, label, example]) => ({ key, area, label, example }));
export const FIELDS: readonly Field[] = [
  ...f('company', [
    ['company.name', 'Your company’s name', 'Duka Works'],
    ['company.legal_name', 'Your company’s registered name', 'Duka Works Limited'],
    ['company.kra_pin', 'Your KRA PIN', 'P051234567X'],
    ['company.address', 'Your address', 'Westlands, Nairobi'],
    ['company.phone', 'Your phone number', '+254 700 000 000'],
    ['company.email', 'Your company’s email', 'hello@duka.example'],
    ['company.website', 'Your website', 'duka.example'],
    ['company.how_to_pay', 'How to pay you', 'Paybill 000000, account INV-0001'],
    ['document.date', 'The date the document is made', '24 December 2026'],
    ['sender.name', 'The name of whoever makes it', 'Achieng Otieno'],
  ]),
  ...f('clients', [
    ['client.name', 'The client’s name', 'Kilima Traders Ltd'],
    ['client.code', 'The client’s ID', 'CL-26-0001'],
    ['client.contact_name', 'The client’s contact person', 'Wanjirũ Kamau'],
    ['client.address', 'The client’s address', 'Moi Avenue, Mombasa'],
    ['client.kra_pin', 'The client’s KRA PIN', 'P051000001A'],
    ['client.tax_id', 'The client’s tax number abroad', '123-45-6789'],
    ['client.email', 'The client’s email', 'accounts@kilima.example'],
    ['client.phone', 'The client’s phone number', '+254 711 000 000'],
    ['client.country', 'The client’s country', 'Kenya'],
  ]),
  ...f('invoices', [
    ['quote.number', 'The quote’s number', 'QUO-2026-0014'],
    ['quote.date', 'The quote’s date', '20 December 2026'],
    ['quote.valid_until', 'The day the quote stands until', '19 January 2027'],
    ['quote.reference', 'The client’s reference on the quote', 'PO 4471'],
    ['quote.notes', 'The note on the quote', 'Installation takes two weeks.'],
    ['quote.net', 'The quote’s total before VAT', 'KES 100,000.00'],
    ['quote.vat', 'The quote’s VAT', 'KES 16,000.00'],
    ['quote.total', 'The quote’s total', 'KES 116,000.00'],
    ['quote.lines', 'The quote’s lines, as a table', ''],
  ]),
  ...f('crm', [
    ['deal.title', 'The deal’s title', 'Network for the Kisumu branch'],
    ['deal.company', 'The company the deal is with', 'Kilima Traders Ltd'],
    ['deal.person', 'The person on the deal’s lead', 'Wanjirũ Kamau'],
  ]),
  ...f('projects', [
    ['project.name', 'The project’s name', 'Kisumu fit-out'],
    ['project.code', 'The project’s code', 'PRJ-26-0003'],
    ['project.start', 'The day the project starts', '5 January 2027'],
    ['project.end', 'The day the project ends', '27 February 2027'],
    ['project.description', 'The project’s description', 'New cabling and Wi-Fi on two floors.'],
  ]),
];
export const FIELD = new Map(FIELDS.map((x) => [x.key, x]));

/** What someone needs to be able to see for each kind of record, and what it is called. */
export const SOURCES: Record<SourceArea, { module: Module; type: 'client' | 'quote' | 'deal' | 'project'; the: string; sees: string }> = {
  clients: { module: 'clients', type: 'client', the: 'the client', sees: 'clients' },
  invoices: { module: 'invoices', type: 'quote', the: 'the quote', sees: 'quotes' },
  crm: { module: 'crm', type: 'deal', the: 'the deal', sees: 'the pipeline' },
  projects: { module: 'projects', type: 'project', the: 'the project', sees: 'projects' },
};

// ----------------------------------------------------------------- blocks

export type Block =
  | { type: 'heading'; level: 1 | 2; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'quote_lines' }
  | { type: 'signature'; party: 'company' | 'client' }
  | { type: 'page_break' }
  /** Written by whoever makes the document, each time. */
  | { type: 'ask'; text: string }
  /** Still to be written in the template itself. No document can be made until it is. */
  | { type: 'gap'; text: string };

export const KINDS = ['proposal', 'contract', 'nda', 'letter'] as const;
export type TemplateKind = (typeof KINDS)[number];
/** The kinds an advocate should read before anyone signs them. */
export const LEGAL_KINDS: readonly TemplateKind[] = ['contract', 'nda'];

// --------------------------------------------------------------- starters
//
// Axyon ships the structure and the blanks, never legal wording (design, W2-D14): where a contract needs
// a term, there is a gap that says what belongs there, and nothing can be made until the company, with
// its advocate, has written it.

const h = (text: string): Block => ({ type: 'heading', level: 1, text });
const p = (text: string): Block => ({ type: 'paragraph', text });
const ask = (text: string): Block => ({ type: 'ask', text });
const gap = (text: string): Block => ({ type: 'gap', text });
const signed: Block[] = [{ type: 'signature', party: 'company' }, { type: 'signature', party: 'client' }];
const PARTIES = p('This agreement is made on {{document.date}} between {{company.legal_name}}, KRA PIN {{company.kra_pin}}, of {{company.address}}, and {{client.name}}, KRA PIN {{client.kra_pin}}, of {{client.address}}.');

export const STARTERS: readonly { key: string; kind: TemplateKind; name: string; about: string; blocks: Block[] }[] = [
  {
    key: 'proposal', kind: 'proposal', name: 'Proposal', about: 'What the client asked for, what you will do and what it costs, from a quote.',
    blocks: [
      p('Prepared for {{client.name}} by {{company.name}}.'),
      h('What you asked for'), ask('What did the client ask for, in their words?'),
      h('What we will do'), ask('What will you do, and by when? Say what is not included too.'),
      h('What it costs'), { type: 'quote_lines' },
      p('These are the prices of quote {{quote.number}}. They stand until {{quote.valid_until}}.'),
      h('Going ahead'), p('If this suits you, sign below and send a copy back to us. Questions are welcome: {{company.phone}} or {{company.email}}.'),
      ...signed,
    ],
  },
  {
    key: 'contract', kind: 'contract', name: 'Services agreement', about: 'The headings of an agreement, with the terms left for you and your advocate to write.',
    blocks: [
      h('Who this is between'), PARTIES,
      h('The work'), ask('Describe the work to be done, and what is not included.'),
      h('The price'), { type: 'quote_lines' }, gap('When payment is due, how it is made, and what happens when it is late.'),
      h('How long it lasts, and ending it'), gap('When the agreement starts and ends, and how either side may end it sooner.'),
      h('Keeping information private'), gap('What each side keeps confidential, and how personal data is looked after.'),
      h('Who owns the work'), gap('Who owns what is made, and from when.'),
      h('If something goes wrong'), gap('What each side is responsible for, and any limit on that.'),
      h('Law and disagreements'), gap('Which law applies, and how a disagreement is settled.'),
      ...signed,
    ],
  },
  {
    key: 'nda', kind: 'nda', name: 'Non-disclosure agreement', about: 'The headings of an NDA, with the terms left for you and your advocate to write.',
    blocks: [
      h('Who this is between'), PARTIES,
      h('Why information is shared'), ask('What are the two sides talking about, and why do they need to share information?'),
      h('What is confidential'), gap('What counts as confidential information, and what does not.'),
      h('What each side must do'), gap('How the information may be used, who may see it, and how it is kept safe.'),
      h('How long it lasts'), gap('How long the duty lasts, and what happens to the information at the end.'),
      h('Law and disagreements'), gap('Which law applies, and how a disagreement is settled.'),
      ...signed,
    ],
  },
  {
    key: 'letter', kind: 'letter', name: 'Letter', about: 'A letter to a client on your company’s paper.',
    blocks: [
      p('{{client.name}}\n{{client.address}}'),
      p('Dear {{client.contact_name}},'),
      ask('Write the letter.'),
      p('Yours sincerely,'),
      p('{{sender.name}}\n{{company.name}}'),
    ],
  },
];
