// Step 16, SECURITY.md risk B1: stale authority in background work.
//
// Background work runs after the request that started it, so each
// consequential action re-checks the acting person's membership and role
// NOW (AGENTS.md, "Authority at run time"). The earlier steps' tests already
// cover most cases (listed in SECURITY.md): an import whose admin is removed
// or demoted mid-run (test/queues), an approver demoted before publish
// (test/workflows), a task whose person is removed while it waits
// (test/tasks), a webhook subscriber removed (test/events). This file adds
// the two missing ones for the Workflow: the approver REMOVED, and the
// starter DEMOTED, between approval and publish.
import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { asOwner, joinCompany, seedDemoSales, setRole, signUpAndConnect, type Connected } from "../helpers.js";

const YEAR = 2026;

async function waitForReport(user: Connected, reportId: string, states: string[]): Promise<any> {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const res = await user.call("get_report_status", { report_id: reportId });
    const report = res.structuredContent?.reports?.[0];
    if (report && states.includes(report.state)) return report;
    if (Date.now() > deadline) throw new Error(`report ${reportId} never reached ${states.join("/")}: ${JSON.stringify(res)}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function publishedAt(orgId: string, reportId: string) {
  const [row] = await asOwner<{ state: string; approved_by: string | null; published_at: string | null }>(
    orgId,
    "SELECT state, approved_by, published_at FROM sales_reports WHERE org_id = $1 AND report_id = $2",
    [orgId, reportId],
  );
  return row!;
}

describe("B1. authority at run time: the Workflow re-checks right before it publishes", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("RuntimeOwner");
    await seedDemoSales(owner.orgId);
  });

  /** Starts a report, waits for approval, approves as `approver`, then runs `meanwhile` in the 10-second retry gap before publish. */
  async function approveThen(starter: Connected, approver: Connected, meanwhile: () => Promise<void>) {
    await using introspector = await introspectWorkflow(env.SALES_REPORTS);
    // The first publish attempt fails, so the run waits for its retry: the
    // change of rights lands after the approval, before the publish.
    await introspector.modifyAll(async (m) => {
      await m.mockStepError({ name: "publish" }, new Error("Neon timeout"), 1);
    });
    const started = await starter.call("start_year_end_report", { year: YEAR });
    const reportId = started.structuredContent.report_id as string;
    await waitForReport(starter, reportId, ["waiting_for_approval"]);
    const approved = await approver.confirmCall("approve_report", { report_id: reportId });
    expect(approved.isError, JSON.stringify(approved)).toBeFalsy();
    await meanwhile();
    const [instance] = await introspector.get();
    await instance!.waitForStatus("complete");
    return { reportId, output: await instance!.getOutput() };
  }

  it("an approver REMOVED between approval and publish: refused, not published", async () => {
    const approver = await joinCompany(owner, "RemovedApprover", "admin");
    const { reportId, output } = await approveThen(owner, approver, async () => {
      const removed = await owner.confirmCall("remove_member", { email: approver.email });
      expect(removed.isError, JSON.stringify(removed)).toBeFalsy();
    });
    expect(output).toEqual({ state: "refused", reason: expect.stringMatching(/no longer a member of the company, so it was not published/) });
    expect(await publishedAt(owner.orgId, reportId)).toMatchObject({ state: "refused", published_at: null, approved_by: null });
  }, 180_000);

  it("a starter DEMOTED mid-run is fine (starting needs no admin), but a starter REMOVED mid-run stops it", async () => {
    // The starter's role doesn't matter (any member may start a report); their
    // membership does. Demote first: still published.
    const starter = await joinCompany(owner, "DemotedStarter", "admin");
    const first = await approveThen(starter, owner, async () => setRole(owner.orgId, starter.userId, "member"));
    expect(first.output).toMatchObject({ state: "published" });

    // Removed: refused.
    const leaver = await joinCompany(owner, "LeavingStarter", "member");
    const second = await approveThen(leaver, owner, async () => {
      const removed = await owner.confirmCall("remove_member", { email: leaver.email });
      expect(removed.isError, JSON.stringify(removed)).toBeFalsy();
    });
    expect(second.output).toEqual({ state: "refused", reason: expect.stringMatching(/started it is no longer a member/) });
    expect((await publishedAt(owner.orgId, second.reportId)).published_at).toBeNull();
  }, 300_000);
});
