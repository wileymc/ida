import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import { createIdentityFixtureApi } from "./peopleIdentityFixture";
import type { AccountEmailPreview } from "../../src/types";

const now = Math.floor(Date.now() / 1000);
const make = (
  id: string,
  threadId: string,
  age: number,
  name: string,
  address: string,
  body: string,
  subject: string,
): AccountEmailPreview => ({
  id,
  thread_id: threadId,
  sent_at: now - age,
  from_name: name,
  from_email: address,
  direction: address.endsWith("@customer.test") ? "incoming" : "outgoing",
  to_emails: address.endsWith("@customer.test")
    ? ["rep@ida.test"]
    : ["alex@customer.test"],
  cc_emails: ["morgan@ida.test"],
  subject,
  body_preview: body.slice(0, 1200),
  body_text: body,
  gmail_url: "https://mail.google.com/mail/u/0/#all/" + id,
});
const thread = [
  make(
    "a1",
    "aa",
    172800,
    "Sales Rep",
    "rep@ida.test",
    "Hi Alex,\n\nAttached is the revised proposal. Can you confirm the rollout scope and who will sign off on security?\n\nThanks!",
    "Re: Enterprise rollout — scope, security review, and next steps",
  ),
  make(
    "a2",
    "aa",
    86400,
    "Morgan Lee",
    "morgan@ida.test",
    "I’ve shared the security questionnaire with our technical team. We should have the responses ready by Thursday.",
    "Re: Enterprise rollout — scope, security review, and next steps",
  ),
  make(
    "a3",
    "aa",
    5400,
    "Alex Rivera",
    "alex@customer.test",
    "Hi team,\n\nThe proposal looks good. We’re aligned on 120 seats for the first phase, with the data team going live in October.\n\nTwo things before we can move forward:\n1. Please send the completed security questionnaire by Thursday.\n2. Can we keep the annual price fixed if we add another 30 seats in Q1?\n\nPriya owns procurement and will join our call on Friday. I’ve copied her so we can keep the approval moving.\n\nThanks,\nAlex",
    "Re: Enterprise rollout — scope, security review, and next steps",
  ),
];
thread[2].cc_emails = [
  "priya.procurement@customer.test",
  "morgan@ida.test",
  ...Array.from(
    { length: 8 },
    (_, index) => `stakeholder.${index + 1}@customer.test`,
  ),
];
thread[2].body_text +=
  "\nVP, Revenue Operations\nhttps://tracking.test/?utm_campaign=launch\n[image: company logo]\nUnsubscribe https://example.test/unsubscribe";
thread[2].original_text =
  thread[2].body_text +
  "\n\nOn Monday, Sales Rep wrote:\n> Please review the proposal.";
thread[2].inline_images = [
  {
    attachment_id: "fixture-inline-image",
    content_id: "architecture-diagram",
    file_name: "architecture-diagram.png",
    content_type: "image/png",
    alt_text: "Architecture diagram",
  },
];
thread[2].attachments = [
  "Security questionnaire v2.pdf",
  "Enterprise rollout architecture and migration plan.pdf",
  ...Array.from(
    { length: 12 },
    (_, index) => `image${String(index + 1).padStart(3, "0")}.png`,
  ),
];
thread.push(
  make(
    "daniel1",
    "daniel",
    3000,
    "Daniel Rodriguez",
    "daniel.rodriguez@customer.test",
    "Hi team,\n\nCan you confirm who will own the security review before our call on Thursday?\n\nThanks,\nDaniel",
    "Security review owner",
  ),
);
const others = [
  make(
    "b1",
    "bb",
    86400,
    "Morgan Lee",
    "morgan@ida.test",
    "Thanks for the introduction. I’ve sent the architecture diagram and outlined the migration approach.\n\nThe next step is a technical workshop with the data team.",
    "Architecture workshop",
  ),
  make(
    "c1",
    "cc",
    259200,
    "Priya Shah",
    "priya@customer.test",
    "Please use this vendor onboarding reference: https://example.test/" +
      "very-long-reference-".repeat(12) +
      "\n\nWe also need your company’s billing contact.",
    "Vendor onboarding",
  ),
  make(
    "d1",
    "dd",
    345600,
    "Sales Rep",
    "rep@ida.test",
    "Thanks for confirming the next steps. What budget should we include in the\nproposal before your team reviews it with finance?\n\nWe can keep the pilot running while your procurement team reviews the\nupdated terms and confirms the rollout schedule. Once those details are\nready, we can use our next check-in to agree on the owners and start\ndate for the first phase.\n\nThanks,\nSales Rep",
    "Friday check-in",
  ),
  make(
    "e1",
    "ee",
    7200,
    "Alexandra Patel-Gomez",
    "alexandra@customer.test",
    "Tuesday works for us. Our procurement lead will join the call.\n\nThanks,\nAlexandra",
    "Procurement joining next call",
  ),
];
let mode = "normal";
const longThread = Array.from({ length: 25 }, (_, index) => {
  const incoming = index >= 15 || index % 2 === 0;
  const body =
    index === 15
      ? "Can you confirm whether SSO is included in the renewal?"
      : index === 20
        ? "Please share the security review owner with procurement."
        : index === 24
          ? "Procurement can proceed once the security owner is confirmed. Can you send the revised order form by Friday?"
          : [
              "The rollout plan has been shared with the team. We are aligned on the October start date.",
              "Our security team has the questionnaire. I will share the completed review once they finish.",
              "The proposed seat count looks right. Finance is reviewing the annual commitment this week.",
              "I've updated the scope to include the data team and sent the architecture notes to your technical lead.",
            ][index % 4];
  return make(
    "long-" + index,
    "long",
    (24 - index) * 86400 + 300,
    incoming ? "Alex Rivera" : "Sales Rep",
    incoming ? "alex@customer.test" : "rep@ida.test",
    body,
    "Renewal scope and security sign-off",
  );
});
const identityApi = createIdentityFixtureApi();
let accountEmailEnabled = false;
const server = await createServer({
  configFile: false,
  root: process.cwd(),
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
  assetsInclude: ["**/*.wasm"],
  worker: { format: "es" },
  plugins: [
    react(),
    {
      name: "email-reader-fixture",
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          const url = new URL(req.url || "/", "http://localhost");
          if (
            [
              "/api/admin/workspaces/qa/features",
              "/api/sync/vault/qa/features",
            ].includes(url.pathname)
          ) {
            if (
              req.method === "PUT" &&
              url.pathname.startsWith("/api/admin/")
            ) {
              let raw = "";
              for await (const chunk of req) raw += chunk;
              accountEmailEnabled =
                JSON.parse(raw).account_email_enabled === true;
            }
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({ account_email_enabled: accountEmailEnabled }),
            );
            return;
          }
          if (url.pathname === "/api/people/identity") {
            const write = req.method === "POST";
            let raw = "";
            if (write) for await (const chunk of req) raw += chunk;
            const result = identityApi(
              write ? JSON.parse(raw) : Object.fromEntries(url.searchParams),
              write,
            );
            res.statusCode = result.status;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(result.body));
            return;
          }
          if (url.pathname === "/__fixture/mode") {
            mode = url.searchParams.get("value") || "normal";
            res.end("ok");
            return;
          }
          if (
            url.pathname === "/api/auth/gmail/account-email-inline-image"
          ) {
            res.setHeader("Content-Type", "application/json");
            res.setHeader("Cache-Control", "no-store");
            res.end(
              JSON.stringify({
                file_name: "architecture-diagram.png",
                content_type: "image/png",
                data_base64: "iVBORw0KGgo=",
              }),
            );
            return;
          }
          if (
            req.method === "POST" &&
            url.pathname === "/api/sync/vault/qa/images/upload"
          ) {
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                url: "https://fixture.test/workspace/qa/images/email.png",
              }),
            );
            return;
          }
          if (
            req.method === "POST" &&
            url.pathname === "/api/sync/vault/qa/images/resolve"
          ) {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ url: "/seo-card.png" }));
            return;
          }
          if (url.pathname !== "/api/auth/gmail/account-email-page")
            return next();
          if (!accountEmailEnabled) {
            res.statusCode = 403;
            res.setHeader("Content-Type", "application/json");
            res.end(
              JSON.stringify({
                error: "feature_disabled",
                message: "Account email is disabled for this workspace",
              }),
            );
            return;
          }
          const older = url.searchParams.has("page_token");
          await new Promise((resolve) => setTimeout(resolve, mode === "slow" ? 2500 : 100));
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "no-store");
          if (mode === "list-error") {
            res.statusCode = 503;
            res.end(JSON.stringify({ message: "Temporary fixture failure" }));
          } else {
            let messages = older
              ? others.slice(2)
              : [...thread, ...others.slice(0, 2)];
            if (mode === "long-thread" && !older)
              messages = [...messages, ...longThread];
            if (mode === "new-reply" && !older)
              messages.push(
                make(
                  "a4",
                  "aa",
                  30,
                  "Alex Rivera",
                  "alex@customer.test",
                  "Can you send the revised order form today?\nThanks,\nAlex",
                  thread[2].subject,
                ),
              );
            if (mode === "thread-error")
              messages = messages.filter(
                (message) => message.thread_id !== "aa",
              );
            res.end(
              JSON.stringify({
                messages: mode === "empty" ? [] : messages,
                next_page_token: older || mode === "empty" ? null : "older",
                failed_thread_ids: mode === "thread-error" ? ["aa"] : [],
              }),
            );
          }
        });
      },
    },
  ],
  server: {
    host: "127.0.0.1",
    port: 5199,
    strictPort: true,
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  },
});
await server.listen();
console.log(
  "Email reader QA: http://127.0.0.1:5199/__tests__/fixtures/emailReader.html",
);
