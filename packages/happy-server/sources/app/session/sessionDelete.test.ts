import fastify from "fastify";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Fastify } from "../api/types";

type SessionRecord = { id: string; accountId: string };
type MessageRecord = { id: string; sessionId: string };

const { state, resetState, seedSession, seedMessage, tx } = vi.hoisted(() => {
    const state = {
        sessions: [] as SessionRecord[],
        messages: [] as MessageRecord[],
    };

    const resetState = () => {
        state.sessions = [];
        state.messages = [];
    };

    const seedSession = (id: string, accountId: string) => {
        state.sessions.push({ id, accountId });
    };

    const seedMessage = (id: string, sessionId: string) => {
        state.messages.push({ id, sessionId });
    };

    const tx = {
        session: {
            findFirst: vi.fn(async ({ where }: any) => (
                state.sessions.find((session) => (
                    session.id === where.id && session.accountId === where.accountId
                )) ?? null
            )),
            delete: vi.fn(async ({ where }: any) => {
                const index = state.sessions.findIndex((session) => session.id === where.id);
                if (index === -1) throw new Error("Session not found");
                return state.sessions.splice(index, 1)[0];
            }),
        },
        sessionMessage: {
            findFirst: vi.fn(async ({ where }: any) => (
                state.messages.find((message) => message.sessionId === where.sessionId) ?? null
            )),
            deleteMany: vi.fn(async ({ where }: any) => {
                const before = state.messages.length;
                state.messages = state.messages.filter((message) => message.sessionId !== where.sessionId);
                return { count: before - state.messages.length };
            }),
        },
        usageReport: { deleteMany: vi.fn(async () => ({ count: 0 })) },
        accessKey: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    };

    return { state, resetState, seedSession, seedMessage, tx };
});

vi.mock("@/storage/inTx", () => ({
    inTx: async (fn: (transaction: any) => unknown) => fn(tx),
    afterTx: (_tx: any, callback: () => void) => callback(),
}));
vi.mock("@/storage/db", () => ({ db: {} }));
vi.mock("@/storage/seq", () => ({ allocateUserSeq: vi.fn(async () => 1) }));
vi.mock("@/utils/randomKeyNaked", () => ({ randomKeyNaked: vi.fn(() => "update-id") }));
vi.mock("@/utils/log", () => ({ log: vi.fn() }));
vi.mock("@/storage/files", () => ({ deleteSessionAttachments: vi.fn(async () => undefined) }));
vi.mock("@/app/events/eventRouter", () => ({
    eventRouter: { emitUpdate: vi.fn() },
    buildDeleteSessionUpdate: vi.fn(() => ({})),
    buildNewSessionUpdate: vi.fn(() => ({})),
    buildSessionActivityEphemeral: vi.fn(() => ({})),
}));

import { sessionDelete } from "./sessionDelete";
import { sessionRoutes } from "../api/routes/sessionRoutes";

async function createApp(): Promise<Fastify> {
    const app = fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
    typed.decorate("authenticate", async (request: any, reply: any) => {
        const userId = request.headers["x-user-id"];
        if (typeof userId !== "string") {
            return reply.code(401).send({ error: "Unauthorized" });
        }
        request.userId = userId;
    });
    sessionRoutes(typed);
    await typed.ready();
    return typed;
}

describe("sessionDelete", () => {
    let app: Fastify;

    beforeEach(() => {
        resetState();
        vi.clearAllMocks();
    });

    afterEach(async () => {
        if (app) await app.close();
    });

    it("deletes an empty owned session when onlyIfEmpty is enabled", async () => {
        seedSession("empty-session", "owner");

        await expect(sessionDelete({ uid: "owner" }, "empty-session", { onlyIfEmpty: true }))
            .resolves.toBe("deleted");
        expect(state.sessions).toEqual([]);
    });

    it("preserves a non-empty owned session when onlyIfEmpty is enabled", async () => {
        seedSession("conversation", "owner");
        seedMessage("message-1", "conversation");

        await expect(sessionDelete({ uid: "owner" }, "conversation", { onlyIfEmpty: true }))
            .resolves.toBe("not-empty");
        expect(state.sessions).toEqual([{ id: "conversation", accountId: "owner" }]);
        expect(state.messages).toEqual([{ id: "message-1", sessionId: "conversation" }]);
    });

    it.each([
        ["missing", "owner"],
        ["owned-by-someone-else", "other-owner"],
    ])("returns not-found for guarded deletion when the session is %s", async (sessionId, ownerId) => {
        if (sessionId === "owned-by-someone-else") seedSession(sessionId, ownerId);

        await expect(sessionDelete({ uid: "owner" }, sessionId, { onlyIfEmpty: true }))
            .resolves.toBe("not-found");
    });

    it("deletes a non-empty owned session without the guard", async () => {
        seedSession("conversation", "owner");
        seedMessage("message-1", "conversation");

        await expect(sessionDelete({ uid: "owner" }, "conversation"))
            .resolves.toBe("deleted");
        expect(state.sessions).toEqual([]);
        expect(state.messages).toEqual([]);
    });

    it("returns success from the guarded DELETE route for an empty owned session", async () => {
        seedSession("empty-session", "owner");
        app = await createApp();

        const response = await app.inject({
            method: "DELETE",
            url: "/v1/sessions/empty-session/empty",
            headers: { "x-user-id": "owner" },
        });

        expect(response.statusCode).toBe(200);
        expect(state.sessions).toEqual([]);
    });

    it.each([
        ["missing", "owner"],
        ["owned-by-someone-else", "other-owner"],
    ])("returns not found from the guarded DELETE route when the session is %s", async (sessionId, ownerId) => {
        if (sessionId === "owned-by-someone-else") seedSession(sessionId, ownerId);
        app = await createApp();

        const response = await app.inject({
            method: "DELETE",
            url: `/v1/sessions/${sessionId}/empty`,
            headers: { "x-user-id": "owner" },
        });

        expect(response.statusCode).toBe(404);
        expect(state.sessions).toEqual(
            sessionId === "owned-by-someone-else"
                ? [{ id: sessionId, accountId: ownerId }]
                : [],
        );
    });

    it("returns conflict from the guarded DELETE route when the session has a message", async () => {
        seedSession("conversation", "owner");
        seedMessage("message-1", "conversation");
        app = await createApp();

        const response = await app.inject({
            method: "DELETE",
            url: "/v1/sessions/conversation/empty",
            headers: { "x-user-id": "owner" },
        });

        expect(response.statusCode).toBe(409);
        expect(state.sessions).toEqual([{ id: "conversation", accountId: "owner" }]);
        expect(state.messages).toEqual([{ id: "message-1", sessionId: "conversation" }]);
    });

    it("keeps the legacy DELETE route unguarded for explicit user deletion", async () => {
        seedSession("conversation", "owner");
        seedMessage("message-1", "conversation");
        app = await createApp();

        const response = await app.inject({
            method: "DELETE",
            url: "/v1/sessions/conversation",
            headers: { "x-user-id": "owner" },
        });

        expect(response.statusCode).toBe(200);
        expect(state.sessions).toEqual([]);
        expect(state.messages).toEqual([]);
    });
});
