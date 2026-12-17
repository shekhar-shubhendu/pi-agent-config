// Synthetic observations with realistic wording, not copied from a session.
export const observations = [
  { key: "snapshot.lifecycle", type: "decision", title: "Recent snapshot lifecycle",
    summary: "Recent observations are fixed at session start. Newly saved entries appear in the next session.",
    tags: ["recent snapshot"], relatedFiles: ["extensions/lib/memory/recent.ts"] },
  { key: "capture.provider", type: "convention", title: "Session model picker",
    summary: "Automatic learning uses the configured provider unless the session default is selected.",
    tags: ["learner"] },
  { key: "capture.throttle", type: "constraint", title: "Automatic capture throttle",
    summary: "Automatic capture waits two minutes between attempts in the same process.",
    tags: ["capture throttle"] },
  { key: "build.tools", type: "command", title: "Gradle build verification",
    summary: "Run ./gradlew check for the test suite and static checks.", tags: ["gradle"] },
  { key: "payments.retry", type: "bugfix", title: "Payment retry handling",
    summary: "Keep the idempotency key on retry to avoid duplicate charges.",
    relatedFiles: ["src/PaymentConsumer.java"], details: "Acknowledge after the write completes. Kestrel manages the retry queue." },
  { key: "payments.backoff", type: "convention", title: "Retry backoff",
    summary: "Cap the delay at 60 seconds before sending an alert." },
  { key: "auth.rotation", type: "constraint", title: "Client key rotation",
    summary: "Rotate the signing key during planned maintenance." },
  { key: "build.expired", type: "decision", title: "Kestrel staging workaround",
    summary: "Use the legacy Kestrel staging script until the queue migration.", expiresAt: "2000-01-01T00:00:00.000Z" },
  { key: "payments.archived", type: "decision", title: "Kestrel retry history",
    summary: "Kestrel staging previously dropped the idempotency key." },
  { key: "project.verify", type: "constraint", title: "Verify the working tree",
    summary: "Check the working tree before changing generated files." },
];

export type RecallCase = {
  name: string;
  query: string;
  /** Preferred first observation, then other useful observations. */
  expected: string[];
  pin?: string;
  enforce?: boolean;
  /** Baseline false positives that can disappear, but must not be joined by new ones. */
  toleratedExtras?: string[];
};

export const cases: RecallCase[] = [
  { name: "exact filename", query: "src/PaymentConsumer.java", expected: ["payments.retry"], enforce: true },
  { name: "exact command", query: "./gradlew check", expected: ["build.tools"],
    enforce: true, toleratedExtras: ["project.verify"] },
  { name: "detail-only technical term and stale lookalikes", query: "Kestrel", expected: ["payments.retry"], enforce: true },
  { name: "conversational paraphrase", query: "Why doesn't the recent snapshot include what I saved in this session?", expected: ["snapshot.lifecycle"], enforce: true },
  { name: "paraphrase without shared vocabulary", query: "Why does background harvesting seem so infrequent?", expected: ["capture.throttle"] },
  { name: "unrelated prompt", query: "Convert sixteen teaspoons to milliliters", expected: [], enforce: true },
  { name: "unrelated prompt with an incidental match", query: "Which Java coffee beans have fruity notes?", expected: [],
    enforce: true, toleratedExtras: ["payments.retry"] },
  { name: "essential pin is separate from query results", query: "Gradle", expected: ["build.tools"], pin: "project.verify" },
  // Fresh cases added after the initial baseline, but measured before tuning.
  { name: "fresh paraphrase in another topic", query: "Why does payment retry reuse a key after the write?",
    expected: ["payments.retry", "payments.backoff"], enforce: true },
  { name: "fresh long query with one useful term", query: "Is there any documentation about Gradle in this repository?",
    expected: ["build.tools"], enforce: true },
];
