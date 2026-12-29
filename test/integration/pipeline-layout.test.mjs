// Two people on one Contact Pipeline board (migration 20261229700001), as real accounts on a local Supabase against a
// running API (see harness.mjs). A and B share a firm; X is a solo counselor elsewhere.
//
// Checks: a drag from a board opened before a teammate's move doesn't undo that move; the dragged card moves and the
// column keeps its order; a deleted neighbour doesn't block a drag; nobody reaches another practice's cards; the body
// without `moved` still writes the whole layout.
import { call, check, sql, user } from "./harness.mjs";

const tag = Date.now();
const A = await user("pl-owner");
const B = await user("pl-member");
const X = await user("pl-outsider");
const created = await call(A.token, "POST", "/firms", { name: `Layout firm ${tag}` });
check("the owner starts a firm", created.status === 201, JSON.stringify(created.body));
await sql(`insert into public.firm_members (firm_id, profile_id, seat_role) values ('${created.body.firmId}', '${B.id}', 'counselor') on conflict do nothing`);
await sql(`update public.profiles set firm_id = '${created.body.firmId}' where id = '${B.id}'`);

const board = async (u) => (await call(u.token, "GET", "/pipeline")).body;
const [first, second, third] = (await board(A)).stages.map((s) => s.id);
const add = async (u, stageId, studentName) => (await call(u.token, "POST", "/pipeline/contacts", { stageId, studentName })).body.id;
const x = await add(A, first, "Xena");
const y = await add(A, first, "Yusuf");
const z = await add(A, first, "Zoe");
const put = (u, layout, moved) => call(u.token, "PUT", "/pipeline/layout", { layout, ...(moved ? { moved } : {}) });
const stageOf = async (id) => (await board(A)).contacts.find((c) => c.id === id)?.stageId;
const column = async (stageId) => (await board(A)).contacts.filter((c) => c.stageId === stageId).sort((p, q) => p.position - q.position).map((c) => c.id);

// Both open the board. B moves Xena; A, whose board still shows Xena in the first stage, moves Yusuf.
const b1 = await put(B, { [first]: [y, z], [second]: [x] }, x);
check("the teammate's move saves", b1.status === 200 && (await stageOf(x)) === second, JSON.stringify(b1.body));
const a1 = await put(A, { [first]: [x, z], [third]: [y] }, y);
check("a drag from the older board saves", a1.status === 200 && (await stageOf(y)) === third, JSON.stringify(a1.body));
check("and the teammate's card stays where they put it", (await stageOf(x)) === second);

// Order inside a column.
await put(A, { [first]: [z], [second]: [x], [third]: [y] }, y);
const back = await put(A, { [third]: [], [first]: [y, z] }, y);
check("the dragged card lands where it was dropped", back.status === 200 && (await column(first)).join() === [y, z].join());
const swap = await put(A, { [first]: [z, y] }, z);
check("a card reorders within its column", swap.status === 200 && (await column(first)).join() === [z, y].join());

// A neighbour deleted since the board was opened.
const gone = await add(A, first, "Gone");
await call(B.token, "DELETE", `/pipeline/contacts/${gone}`);
const past = await put(A, { [first]: [z, gone], [second]: [x, y] }, y);
check("a deleted neighbour doesn't block the drag", past.status === 200 && (await stageOf(y)) === second, JSON.stringify(past.body));

// Refusals.
const absent = await put(A, { [first]: [z] }, y);
check("the moved card has to be in the layout", absent.status === 400, JSON.stringify(absent.body));
const twice = await put(A, { [first]: [y, z], [third]: [y] }, y);
check("a card can't be in two stages", twice.status >= 400 && twice.status < 500 && (await stageOf(y)) === second, JSON.stringify(twice.body));
const deleted = await put(A, { [first]: [gone] }, gone);
check("moving a deleted card is refused", deleted.status >= 400 && deleted.status < 500, JSON.stringify(deleted.body));
const theirStage = (await board(X)).stages[0].id;
const outsider = await put(X, { [theirStage]: [y] }, y);
check("another practice can't move the card", outsider.status >= 400 && outsider.status < 500 && (await stageOf(y)) === second, JSON.stringify(outsider.body));

// The older body.
const old = await put(A, { [first]: [z, y], [second]: [x] });
check("the body without `moved` still writes the whole layout", old.status === 200 && (await stageOf(y)) === first, JSON.stringify(old.body));
