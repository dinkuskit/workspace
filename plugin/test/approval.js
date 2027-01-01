import { generateKeyPairSync, sign } from "node:crypto";
import workspace from "../dist/index.mjs";

// Disposable independent signer. No signing code or private key in the plugin.
export function reviewer() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const storeId = "test-store";
  return {
    config: { storeId, publicKey: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url").toString("hex") },
    approve(actor, input, issuedAt = Date.now(), expiresAt = issuedAt + 120_000) {
      const tool = "name" in input ? "workspace_project_create" : "workspace_project_archive";
      const payload = ["workspace/v1", workspace.id, storeId, actor, tool, input.expectedRevision,
        input.idempotencyKey, input.name ?? input.projectId, issuedAt, expiresAt];
      const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString("hex");
      return { ...input, approval: { issuedAt, expiresAt, signature } };
    },
  };
}
