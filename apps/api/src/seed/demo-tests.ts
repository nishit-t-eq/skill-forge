import type { Difficulty, FlashcardDeck, GuidedConfig, HomeworkConfig, QuestionType, TestConfig, WrittenConfig } from '@skillforge/shared';

/** A demo question for the question bank (made-up content, spec Section 17). */
export interface DemoQuestion {
  type: QuestionType;
  prompt: string;
  options: { id: string; text: string; isCorrect: boolean }[];
  explanation: string;
  hint: string | null;
  points: number;
  difficulty: Difficulty;
  tags: string[];
  /** Written answers only. */
  written?: WrittenConfig;
}

const tf = (
  prompt: string,
  answer: boolean,
  explanation: string,
  difficulty: Difficulty,
  tags: string[],
  hint: string | null = null,
): DemoQuestion => ({
  type: 'TRUE_FALSE',
  prompt,
  options: [
    { id: 't', text: 'True', isCorrect: answer },
    { id: 'f', text: 'False', isCorrect: !answer },
  ],
  explanation,
  hint,
  points: 1,
  difficulty,
  tags,
});

const single = (
  prompt: string,
  options: string[],
  correct: number,
  explanation: string,
  difficulty: Difficulty,
  tags: string[],
  hint: string | null = null,
): DemoQuestion => ({
  type: 'MCQ_SINGLE',
  prompt,
  options: options.map((text, i) => ({ id: String.fromCharCode(97 + i), text, isCorrect: i === correct })),
  explanation,
  hint,
  points: 1,
  difficulty,
  tags,
});

const multi = (
  prompt: string,
  options: string[],
  correct: number[],
  explanation: string,
  difficulty: Difficulty,
  tags: string[],
  hint: string | null = null,
): DemoQuestion => ({
  type: 'MCQ_MULTI',
  prompt,
  options: options.map((text, i) => ({ id: String.fromCharCode(97 + i), text, isCorrect: correct.includes(i) })),
  explanation,
  hint,
  points: 2,
  difficulty,
  tags,
});

const SEC = ['security'];

/** Eight questions; the Security Awareness quiz draws five of them for each attempt. */
export const SECURITY_QUESTIONS: DemoQuestion[] = [
  single(
    'An email from "IT Support" asks you to confirm your password through a link. What should you do?',
    ['Click the link and confirm', 'Reply with your password', 'Report it to the security team and delete it', 'Forward it to your team'],
    2,
    'IT never asks for your password. Reporting helps the security team warn others.',
    'EASY',
    SEC,
  ),
  tf('It is fine to reuse your work password on a personal shopping site.', false, 'A leak on any site would expose your work account too.', 'EASY', SEC),
  single(
    'Which password is the strongest?',
    ['Summer2026!', 'correct-horse-battery-staple-lamp', 'P@ssw0rd', 'Your pet name and birth year'],
    1,
    'Long passphrases of random words are both strong and easy to remember.',
    'EASY',
    SEC,
  ),
  multi(
    'Which of these are signs of a phishing message? Choose all that apply.',
    ['Urgent pressure to act now', 'A sender address that almost matches a real one', 'Your manager’s usual sign-off', 'A request for sign-in details'],
    [0, 1, 3],
    'Urgency, look-alike addresses and requests for credentials are classic warning signs.',
    'MEDIUM',
    SEC,
  ),
  tf('You should lock your screen whenever you leave your desk, even for a minute.', true, 'An unlocked screen lets anyone act as you.', 'EASY', SEC),
  single(
    'You find a USB stick in the car park. What is the safe choice?',
    ['Plug it in to find the owner', 'Hand it to the security team without plugging it in', 'Keep it for personal use', 'Format it on your laptop'],
    1,
    'Unknown drives can carry malware that runs the moment they are connected.',
    'MEDIUM',
    SEC,
  ),
  single(
    'Where should customer data be stored?',
    ['On your desktop for quick access', 'In a personal cloud drive', 'Only in the approved company systems', 'In an email draft'],
    2,
    'Approved systems keep access control, backups and audit trails in place.',
    'MEDIUM',
    SEC,
  ),
  multi(
    'A caller says they are from the bank and asks for a one-time code sent to your phone. Which steps are right? Choose all that apply.',
    ['Give the code so they can verify you', 'End the call', 'Call the bank back on the number from its official website', 'Report the call to the security team'],
    [1, 2, 3],
    'Never share one-time codes. Call back on a number you looked up yourself, and report the attempt.',
    'HARD',
    SEC,
  ),
];

const CRM = ['crm'];

/** Ten practice questions for CRM Scenarios, with hints. */
export const CRM_QUESTIONS: DemoQuestion[] = [
  single(
    'A lead has replied asking for pricing. Which stage should the opportunity move to?',
    ['Closed lost', 'Qualified', 'Prospecting', 'Archived'],
    1,
    'A reply with a buying question shows interest, so the lead is qualified.',
    'EASY',
    CRM,
    'Think about what the reply tells you about their interest.',
  ),
  tf('Every call with a customer should be logged against the account in the CRM.', true, 'Logged calls give the whole team the full history.', 'EASY', CRM, 'Who else might call this customer next week?'),
  single(
    'Two records exist for the same company. What is the best action?',
    ['Keep both to be safe', 'Delete the older one', 'Merge them, keeping the most complete details', 'Rename one'],
    2,
    'Merging keeps one clean record with all the history.',
    'MEDIUM',
    CRM,
    'Duplicates split the history of one customer.',
  ),
  single(
    'A deal’s close date has passed and the buyer has gone quiet. What should you do first?',
    ['Mark it closed won', 'Update the close date after contacting the buyer', 'Leave it as it is', 'Delete the opportunity'],
    1,
    'Forecasts depend on realistic close dates, so check with the buyer and update it.',
    'MEDIUM',
    CRM,
    'Your manager’s forecast reads this field.',
  ),
  multi(
    'Which details belong in a call note? Choose all that apply.',
    ['The agreed next step', 'Who attended', 'Your personal opinion of the buyer’s accent', 'Any objections raised'],
    [0, 1, 3],
    'Notes should be factual and useful for the next person who reads them.',
    'MEDIUM',
    CRM,
    'Would a colleague taking over the deal need it?',
  ),
  tf('It is fine to store a customer’s card number in a CRM note field.', false, 'Card numbers must never sit in free-text fields.', 'EASY', CRM, 'Think about who can read a note field.'),
  single(
    'Which report best shows where deals are getting stuck?',
    ['Pipeline by stage over time', 'List of all contacts', 'Login history', 'Product catalogue'],
    0,
    'Seeing how long deals stay in each stage shows the bottleneck.',
    'HARD',
    CRM,
    'Look for a report that shows movement between stages.',
  ),
  single(
    'A customer asks to stop receiving marketing emails. What do you do in the CRM?',
    ['Nothing, sales emails are different', 'Set their marketing preference to opted out', 'Delete the contact', 'Move them to another list'],
    1,
    'The preference flag keeps every team’s emails in line with the request.',
    'EASY',
    CRM,
    'There is a field made for exactly this.',
  ),
  multi(
    'Which fields should be filled in before a deal moves to "Proposal sent"? Choose all that apply.',
    ['Deal value', 'Decision maker', 'Expected close date', 'The buyer’s favourite colour'],
    [0, 1, 2],
    'Value, decision maker and close date make the proposal stage meaningful for forecasting.',
    'HARD',
    CRM,
    'Which fields would your manager ask about in a pipeline review?',
  ),
  tf('When a deal is lost, recording the reason helps the team improve.', true, 'Loss reasons reveal patterns in pricing, timing and competition.', 'EASY', CRM, 'What could the next deal learn from this one?'),
];

/** Security Awareness: five questions drawn from the eight tagged "security". */
export const SECURITY_TEST: TestConfig = {
  selection: { mode: 'POOL', rules: [{ count: 5, tags: ['security'], difficulty: null }] },
  shuffle: true,
  revealRule: 'AFTER_PASS_OR_LAST',
  hintsAllowed: false,
};

/** CRM Scenarios: all ten questions in a fixed order, with hints and answers after each attempt. */
export const crmTest = (questionIds: string[]): TestConfig => ({
  selection: { mode: 'FIXED', questionIds },
  shuffle: false,
  revealRule: 'AFTER_EACH_ATTEMPT',
  hintsAllowed: true,
});

/** Product Pitch Mastery: the three checkpoint questions (Content Studio Part 3). */
export const PITCH_QUESTIONS: DemoQuestion[] = [
  single(
    'What should the first minute of a product pitch focus on?',
    ['A full feature list', 'The customer’s problem in their own words', 'The price', 'Our company history'],
    1,
    'Starting from the customer’s problem earns attention for everything after it.',
    'EASY',
    ['pitch'],
  ),
  tf('A good pitch ends with a clear, agreed next step.', true, 'Without a next step, interest fades.', 'EASY', ['pitch']),
  single(
    'A buyer says “we already use a competitor”. What is the best reply?',
    ['Say the competitor is poor', 'Drop the pitch', 'Ask what works well for them today and what they would change', 'Offer a discount at once'],
    2,
    'Questions uncover gaps without attacking the buyer’s choice.',
    'MEDIUM',
    ['pitch'],
  ),
];

/** Product Pitch Mastery: a written introduction, the pitch guide PDF when there is one, a checkpoint and a reflection. */
export const pitchGuided = (questionIds: string[], guideAssetId: string | null): GuidedConfig => ({
  steps: [
    {
      key: 'pitch-intro',
      type: 'READING',
      title: 'What makes a pitch work',
      bodyMd:
        '# What makes a pitch work\n\nA pitch is a conversation, not a speech. Start with the customer’s problem, show how we solve it with one short example, and agree a next step.\n\n- **Problem** in their words\n- **Proof** with one example\n- **Next step** with a date',
      assetId: null,
      requiredPct: 100,
    },
    ...(guideAssetId
      ? [{ key: 'pitch-guide', type: 'READING' as const, title: 'The pitch guide', bodyMd: null, assetId: guideAssetId, requiredPct: 100 }]
      : []),
    { key: 'pitch-check', type: 'CHECKPOINT', title: 'Check your understanding', questionIds, passPct: 70 },
    {
      key: 'pitch-reflect',
      type: 'REFLECTION',
      title: 'Plan your next pitch',
      prompt: 'Think of a customer you will meet soon. What problem will you open with, and what next step will you ask for?',
      minChars: 120,
    },
  ],
});

/** Text of the Product Pitch guide PDF. */
export const PITCH_GUIDE: string[][] = [
  ['Product Pitch Guide', '', '1. Open with the problem', 'Repeat the customer problem in their own words before any feature.'],
  ['2. Show one proof', 'One short customer example beats ten features.', '', '3. Agree the next step', 'Ask for a meeting, a trial or an introduction, with a date.'],
];

/** Sales Objection Terms: twenty made-up cards, 80% mastery, ten per session. */
export const OBJECTION_DECK: FlashcardDeck = {
  cardsPerSession: 10,
  masteryPct: 80,
  cards: (
    [
      ['Price objection', 'The buyer says it costs too much; ask what they compare the price with.'],
      ['Timing objection', 'The buyer says “not now”; ask what would need to change for now to be right.'],
      ['Authority objection', 'The buyer cannot decide alone; ask who else should join the next call.'],
      ['Need objection', 'The buyer does not see the problem; ask about the cost of doing nothing.'],
      ['Trust objection', 'The buyer doubts us; offer a reference customer of a similar size.'],
      ['Status quo bias', 'Preferring the current way because change feels risky.'],
      ['Feel, felt, found', 'I understand how you feel; others felt the same; here is what they found.'],
      ['Isolating the objection', 'Asking “apart from this, is there anything else stopping you?”'],
      ['Reframing', 'Turning an objection into a question the product answers.'],
      ['Trial close', 'A question that tests readiness, such as “does this fit how your team works?”'],
      ['Champion', 'A person inside the buyer’s company who wants our solution to win.'],
      ['Decision criteria', 'The list the buyer uses to compare options.'],
      ['Total cost of ownership', 'All costs over time: licences, set-up, training and support.'],
      ['Return on investment', 'The gain from the purchase compared with its cost.'],
      ['Stall', 'A vague delay such as “send me some information”, hiding the real objection.'],
      ['Smoke screen', 'A stated objection that is not the real reason.'],
      ['Boomerang', 'Showing that the reason given against buying is a reason to buy.'],
      ['Social proof', 'Evidence that similar customers chose us and succeeded.'],
      ['Mutual action plan', 'Agreed steps and dates for buyer and seller up to the decision.'],
      ['Walk-away point', 'The terms below which we will not agree, set before the negotiation.'],
    ] as const
  ).map(([front, back], i) => ({
    key: `objection-${String(i + 1).padStart(2, '0')}`,
    front,
    back,
    hint: null,
    imageAssetId: null,
  })),
};

/** Text of the Security Awareness handbook, one array of lines per page. */
export const SECURITY_HANDBOOK: string[][] = [
  [
    'Security Awareness Handbook',
    '',
    '1. Spotting phishing',
    'Phishing messages create urgency, use look-alike sender addresses',
    'and ask for sign-in details. When in doubt, report the message to',
    'the security team and delete it. IT will never ask for your password.',
  ],
  [
    '2. Passwords and sign-in',
    'Use a long passphrase of random words for each account and never',
    'reuse your work password elsewhere. Never share one-time codes,',
    'even with someone who says they are from your bank or from IT.',
  ],
  [
    '3. Devices and data',
    'Lock your screen whenever you leave your desk. Do not plug in',
    'unknown USB drives: hand them to the security team. Keep customer',
    'data only in the approved company systems, never on your desktop,',
    'in personal cloud drives or in email drafts.',
  ],
];

const pdfText = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);

/** A small, valid PDF with one page of Helvetica text per entry. */
export function makeDemoPdf(pages: string[][]): Buffer {
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 4 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  pages.forEach((lines, i) => {
    const pageId = pageIds[i]!;
    const body = ['BT', '/F1 14 Tf', '18 TL', '72 740 Td', ...lines.map((l) => `(${pdfText(l)}) '`), 'ET'].join('\n');
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId + 1} 0 R >>`;
    objects[pageId + 1] = `<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`;
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1');
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** Written answer questions for the Consultative Selling Exam (Part 4b, made-up content). */
export const CONSULTATIVE_QUESTIONS: DemoQuestion[] = [
  {
    type: 'WRITTEN',
    prompt: 'A customer says your product is too expensive. Describe how you would respond in a consultative way.',
    options: [],
    explanation: '',
    hint: null,
    points: 10,
    difficulty: 'MEDIUM',
    tags: ['consultative'],
    written: {
      modelAnswer: 'Acknowledge the concern, ask open questions about the budget and the cost of the problem, then link the price to the value they told you about.',
      answerSize: 'LONG',
      minWords: 40,
      items: [
        { key: 'ack', label: 'Acknowledges the concern', maxPoints: 3, keywords: ['understand'] },
        { key: 'ask', label: 'Asks open questions', maxPoints: 4, keywords: ['question', 'budget'] },
        { key: 'value', label: 'Links price to value', maxPoints: 3, keywords: ['value'] },
      ],
    },
  },
  {
    type: 'WRITTEN',
    prompt: 'List three questions you would ask in a first discovery call, and say why each one matters.',
    options: [],
    explanation: '',
    hint: null,
    points: 6,
    difficulty: 'EASY',
    tags: ['consultative'],
    written: {
      modelAnswer: 'What problem are you trying to solve? Who else is involved in the decision? What happens if nothing changes?',
      answerSize: 'LONG',
      minWords: 30,
      items: [
        { key: 'three', label: 'Three relevant questions', maxPoints: 3, keywords: ['problem', 'decision'] },
        { key: 'why', label: 'Explains why each matters', maxPoints: 3, keywords: ['because'] },
      ],
    },
  },
];

export const consultativeTest = (questionIds: string[]): TestConfig => ({
  selection: { mode: 'FIXED', questionIds },
  shuffle: false,
  revealRule: 'NEVER',
  hintsAllowed: false,
});

/** The Data Handling Reflection homework (Part 4b, made-up content). */
export const DATA_REFLECTION_HOMEWORK: HomeworkConfig = {
  instructions:
    'Describe how you classify and store customer data in your daily work.\n\n- Name the data classes you handle.\n- Explain where each class is stored and who can see it.\n- Attach any checklist or diagram you use (optional).',
  starterAssetIds: [],
  written: {
    modelAnswer: 'Names public, internal and confidential data; stores confidential data only in approved systems with access limited to the team that needs it; deletes it when no longer needed.',
    answerSize: 'LONG',
    minWords: 80,
    items: [
      { key: 'classes', label: 'Names the data classes', maxPoints: 4, keywords: ['confidential', 'internal'] },
      { key: 'storage', label: 'Explains storage and access', maxPoints: 4, keywords: ['access', 'stored'] },
      { key: 'retention', label: 'Mentions deleting old data', maxPoints: 2, keywords: ['delete'] },
    ],
  },
};
