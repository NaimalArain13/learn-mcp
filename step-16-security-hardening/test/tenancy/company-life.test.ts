// A company's life (book lesson 18.14): invite, accept, work in a second
// company by reconnecting, demote, remove. The role decides what a call may
// do; membership decides whose data it may touch. Both are read on every
// request, so a change takes effect on the very next call, with the same token.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { acceptInvitation, seedDemoSales, setRole, signUpAndConnect, verifyEmail, type Connected } from "../helpers.js";

const PASSWORD = "correct-horse-battery";

describe("a company's life", () => {
  let owner: Connected;
  beforeAll(async () => {
    owner = await signUpAndConnect("Owner");
    await seedDemoSales(owner.orgId);
  });

  /** Invites someone, has them sign up, verify and accept, then connect to this company. */
  async function join(name: string, role: "member" | "admin"): Promise<Connected> {
    const email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
    const invited = await owner.call("invite_member", { email, role });
    expect(invited.isError).toBeFalsy();
    // Sign up first (their own personal company comes with it), then verify.
    const first = await acceptInvitation(invited.structuredContent.invitation.accept_url, { name, email, password: PASSWORD });
    expect(first.status).toBe(403);
    await verifyEmail(email);
    const accepted = await acceptInvitation(invited.structuredContent.invitation.accept_url, { email, password: PASSWORD });
    expect(accepted.status).toBe(200);
    // Now in two companies: they choose this one when they connect.
    return signUpAndConnect(name, { existing: { email, password: PASSWORD }, chooseOrgId: owner.orgId });
  }

  describe("invitations", () => {
    it("an admin gets a link to give the person, and asking twice gives the same one", async () => {
      const first = await owner.call("invite_member", { email: "Nadia@Example.com" });
      expect(first.isError).toBeFalsy();
      const { invitation } = first.structuredContent;
      expect(invitation).toMatchObject({ email: "nadia@example.com", role: "member", reused: false });
      expect(invitation.accept_url).toMatch(/^http:\/\/localhost\/accept-invitation\?id=/);
      const again = await owner.call("invite_member", { email: "nadia@example.com" });
      expect(again.structuredContent.invitation).toMatchObject({ accept_url: invitation.accept_url, reused: true });
    });

    it("only the invited, VERIFIED email can accept", async () => {
      const email = `invitee-${crypto.randomUUID()}@example.com`;
      const { structuredContent } = await owner.call("invite_member", { email });
      const url = structuredContent.invitation.accept_url;
      // Someone else, even verified, holding the link: refused.
      const stranger = `stranger-${crypto.randomUUID()}@example.com`;
      await acceptInvitation(url, { name: "Stranger", email: stranger, password: PASSWORD }).catch(() => {});
      await verifyEmail(stranger);
      expect((await acceptInvitation(url, { email: stranger, password: PASSWORD })).status).toBe(403);
      // The right address, but not verified: refused, because anyone can sign up with any address.
      const unverified = await acceptInvitation(url, { name: "Invitee", email, password: PASSWORD });
      expect(unverified.status).toBe(403);
      expect(JSON.stringify(unverified.body)).toMatch(/verif/i);
      // Verified: accepted.
      await verifyEmail(email);
      expect((await acceptInvitation(url, { email, password: PASSWORD })).status).toBe(200);
    });

    it("says so when the person is already a member", async () => {
      const res = await owner.call("invite_member", { email: owner.email });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/already a member/);
    });
  });

  describe("two companies, one connection each", () => {
    it("a new member reconnects into the company and sees its data with the member role", async () => {
      const member = await join("Hamza", "member");
      expect(member.orgId).toBe(owner.orgId);
      const companies = (await member.call("list_my_companies")).structuredContent.companies;
      expect(companies).toHaveLength(2);
      expect(companies.filter((c: { current: boolean }) => c.current)).toEqual([expect.objectContaining({ role: "member", tier: "shared" })]);
      const orders = await member.call("list_orders", { limit: 1 });
      expect(orders.structuredContent.matching.orders).toBeGreaterThan(0);
    });

    it("list_my_companies tells the user to reconnect, and shows no company ids", async () => {
      const member = await join("Iqra", "member");
      const res = await member.call("list_my_companies");
      expect(res.content[0].text).toMatch(/reconnect/i);
      expect(JSON.stringify(res)).not.toContain(owner.orgId);
    });
  });

  describe("roles: what a member may not do", () => {
    it("refuses every admin tool to a member, with a clear 403, and changes nothing", async () => {
      const member = await join("Bilal", "member");
      const before = (await owner.call("get_company_settings")).structuredContent.settings;
      for (const [tool, args] of [
        ["update_company_settings", { sales_threshold: 1 }],
        ["invite_member", { email: "friend@example.com" }],
        ["remove_member", { email: owner.email }],
        ["list_company_members", {}],
      ] as const) {
        const res = await member.call(tool, args);
        expect(res.isError, tool).toBe(true);
        expect(res.content[0].text, tool).toMatch(/^403 Forbidden: only an admin/);
      }
      expect((await owner.call("get_company_settings")).structuredContent.settings).toEqual(before);
      // The owner is still a member: remove_member didn't run.
      expect((await owner.call("list_orders", { limit: 1 })).isError).toBeFalsy();
    });

    it("an invited admin may change settings; once demoted, the same token may not", async () => {
      const admin = await join("Zara", "admin");
      const saved = await admin.call("update_company_settings", { sales_threshold: 750000 });
      expect(saved.isError).toBeFalsy();
      expect(saved.structuredContent.settings.sales_threshold).toBe(750000);
      await setRole(owner.orgId, admin.userId, "member");
      const refused = await admin.call("update_company_settings", { sales_threshold: 1 });
      expect(refused.content[0].text).toMatch(/^403 Forbidden/);
      // Still a member, so still reads the company's data.
      expect((await admin.call("get_company_settings")).structuredContent.settings.sales_threshold).toBe(750000);
    });
  });

  describe("removal", () => {
    it("a removed member's next call is refused, with the token they already hold", async () => {
      const member = await join("Usman", "member");
      expect((await member.call("list_orders", { limit: 1 })).isError).toBeFalsy();
      const removed = await owner.confirmCall("remove_member", { email: member.email });
      expect(removed.structuredContent.removed.email).toBe(member.email.toLowerCase());
      const next = await member.rpc("tools/call", { name: "list_orders", arguments: { limit: 1 } });
      expect(next.result).toBeUndefined();
      expect(next.error.message).toMatch(/403 Forbidden: you are no longer a member/);
      // Their own personal company is untouched: they can still connect to it.
      const own = await signUpAndConnect("Usman", { existing: { email: member.email, password: member.password } });
      expect(own.orgId).not.toBe(owner.orgId);
    });

    it("an admin can't remove themselves, and an unknown address gets a plain 'not found'", async () => {
      const self = await owner.confirmCall("remove_member", { email: owner.email });
      expect(self.content[0].text).toMatch(/can't remove yourself/);
      const other = await signUpAndConnect("Elsewhere");
      const unknown = await owner.confirmCall("remove_member", { email: other.email });
      const nobody = await owner.confirmCall("remove_member", { email: "nobody@example.com" });
      // Someone in another company and someone who doesn't exist get the same words.
      expect(unknown.content[0].text.replace(other.email.toLowerCase(), "X")).toBe(nobody.content[0].text.replace("nobody@example.com", "X"));
      // And the other company's member wasn't touched.
      expect((await other.call("list_my_companies")).isError).toBeFalsy();
    });

    it("removing a member also cancels their invitations, so an old link can't bring them back", async () => {
      const member = await join("Ayesha", "member");
      const [invitation] = (
        await env.DB.prepare(`SELECT "id" FROM "invitation" WHERE "organizationId" = ? AND "email" = ?`).bind(owner.orgId, member.email.toLowerCase()).all<{ id: string }>()
      ).results;
      expect(invitation).toBeDefined();
      await owner.confirmCall("remove_member", { email: member.email });
      const again = await acceptInvitation(`http://localhost/accept-invitation?id=${invitation!.id}`, { email: member.email, password: member.password });
      expect(again.status).toBe(400);
    });
  });
});
