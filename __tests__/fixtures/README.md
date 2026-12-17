# Email reader interaction harness

Run from the worktree root:

```sh
bun __tests__/fixtures/serveEmailReader.ts
```

Open http://127.0.0.1:5199/__tests__/fixtures/emailReader.html. This mounts the actual
AccountEmailSection with its real browser request adapter against a local synthetic
API. It does not access Gmail or send AI requests.

Manual checks:

- The sample workspace starts with Account email off. Use the real admin toggle above the reader to enable it; the email section appears after saving. Disable it again: the section disappears and its cached messages are removed. The synthetic API also returns 403 while disabled. This switch only changes the sample workspace, never a real workspace.

- Dark and light themes; normal, 330px and 860px widths; long subjects and URLs stay within rows. At wide width, load older and open Friday check-in: the hard-wrapped plain-text paragraphs reflow across the reader instead of leaving an empty column.
- Expand a conversation to read the latest four messages continuously in chronological order. The row and its chevron remain visible; select the same row to collapse it or another row to switch conversations. Detected request text uses the accent color in its source message without changing the message layout.
- Long thread loads 25 messages. Show earlier messages reveals eight at a time without hiding the recent exchange.
- Message bodies hide signatures, tracking URLs, logos and quoted history; useful links remain clickable with short hostname labels.
- Only the signed-in sender is called You; a teammate retains their own name.
- Open Security review owner, then More thread options → Thread details & attachments. Select Link to person, choose Drodrigues and confirm Link address. People shows +1 email, the email uses that person's avatar, and a name suggestion appears. The harness exercises the real dialog, request adapter and browser SQLite cache with synthetic contact data only.
- Manage Drodrigues lets you make the new address primary, retire/restore the old address, and merge the synthetic Daniel Rodriguez duplicate. Merge requires explicit name/title choices. The surviving card keeps all addresses and its avatar seed. These actions never modify real contacts. PostgreSQL merge/alias behavior is covered separately in server/tests/people_identity.rs.
- In Manage person, Edit details saves the name and job title together. Edit on any email lets you correct the address; replacing the primary promotes the replacement and retires the previous address for history. An address already linked to this person cannot be used as a replacement; another person's address offers Review merge. Cancel or Escape discards an edit. Check the dialog at 330px width. Database tests cover atomic edits, collisions, stale revisions, and preserving account links.
- Click Use Daniel Rodriguez in People: both switch to DR together, the suggestion disappears, and the title stays Security lead. Alex Rivera receives no suggestion because the existing name is already curated. The fixture name-suggestion action changes React state only; the production action rereads and updates the actual People record.
- Status is a compact icon-and-label immediately beside the sender and message time, below the subject. Load older to see both Waiting on customer with an explicit Sent 4d ago timestamp and Review new reply with the incoming message age; the full date remains in the timestamp tooltip. Long sender names truncate without pushing statuses outside the row.
- Messages have no individual expanders, action buttons or attachment footers; paragraph spacing stays consistent and numbered list lines stay together.
- Enterprise rollout has 14 attachments and a long Cc list. Neither appears in the default reading flow. More thread options → Thread details & attachments opens a single dialog; its message selector changes the metadata and attachments displayed. Escape closes it and returns focus. Attachment filenames open Gmail only when clicked. There is no Original email button or separate raw-message panel.
- Reply in Gmail and Set/View follow-up live in one sticky toolbar per conversation. The overflow contains details, Use in Ida and Mark reviewed. Check keyboard focus, Escape and outside-click dismissal without losing reading position.
- Use in Ida prepares chronological, cleaned context with source links; nothing is sent automatically.
- Mark reviewed lowers the review count without interrupting the open conversation. New customer reply then Refresh email resurfaces it.
- A fixture task puts Architecture workshop in Follow up today. View follow-up selects its existing task.
- Set follow-up opens the actual TaskModal with an editable date, quoted asks and an Email source link. Cancel afterward: the harness has no workspace configured and does not test saving a task to a live account.
- Fail refresh then Refresh email retains the rows alongside an alert notice. Use the header Refresh email button to retry.
- Leave account unmounts the real reader; Revisit account immediately restores all loaded pages. Within ten minutes, revisiting makes no email request (test with Fail refresh enabled before leaving). Older data revalidates in the background; inactive pages stay in memory for 60 minutes.
- Fail thread then Refresh email retains previously loaded text for the failed conversation with an alert notice; Restore API then Refresh email recovers it.
- Load older exposes additional conversations in the account-scoped, recent-first list.
- Empty state renders the empty notice; Reset reviews clears only this fixture profile's local review IDs.

The live integration requires the updated local server and desktop command build.
This harness verifies the reader, pagination, task draft and context event, not
Google OAuth, live task persistence or delivery of an actual chat request.
CID-referenced pasted images render through the private workspace image pipeline;
regular attachment filenames link to Gmail.
