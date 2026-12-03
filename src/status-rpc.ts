import { Rpc } from "@opencode/plugin/rpc";

export interface StatusIdentity {
  id: string;
  label: string;
  pubkey?: string;
  state: string;
  sessionID?: string;
  title?: string;
  directory?: string;
  community?: string;
  communities?: { id: string; name: string; status: string }[];
  communitiesError?: string;
  error?: string;
}

export interface StatusSnapshot {
  identities: StatusIdentity[];
  current?: StatusIdentity;
  error?: string;
}

const identity = {
  type: "object",
  properties: {
    id: { type: "string" },
    label: { type: "string" },
    pubkey: { type: "string" },
    state: { type: "string" },
    sessionID: { type: "string" },
    title: { type: "string" },
    directory: { type: "string" },
    community: { type: "string" },
    communities: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, name: { type: "string" }, status: { type: "string" } },
        required: ["id", "name", "status"],
        additionalProperties: false,
      },
    },
    communitiesError: { type: "string" },
    error: { type: "string" },
  },
  required: ["id", "label", "state"],
  additionalProperties: false,
} as const;

/** Public status only: never expose signer secrets or daemon storage paths. */
export const ConcordStatus = Rpc.define({
  id: "concord.status",
  methods: {
    snapshot: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          identities: { type: "array", items: identity },
          current: identity,
          error: { type: "string" },
        },
        required: ["identities"],
        additionalProperties: false,
      },
    },
  },
  events: {},
});
