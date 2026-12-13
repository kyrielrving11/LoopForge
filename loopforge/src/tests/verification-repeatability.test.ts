import { it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CommandEvidenceProvider, EvidenceCollector } from "../evidence-provider.js";
import { testCommandProvider } from "./_helpers.js";

it("uses a stable command key only within the same loop, branch, round, attempt, phase and config", async () => {
  const config = { ...testCommandProvider(), phase: "both" as const,
    args: ["-e", "console.log(process.env.LOOPFORGE_VERIFICATION_KEY)"] };
  const scope = { branchId: "root", round: 1, attempt: 1 };
  const key = async (verificationScope = scope, phase: "before" | "after" = "after",
    loopId = "repeat", name = "verify") => {
    const provider = new CommandEvidenceProvider({ ...config, name });
    const [observation] = await new EvidenceCollector([provider]).collectAsync({
      verificationScope, phase, loopId, timeoutMs: 5000,
    });
    assert.ok(observation?.kind === "command");
    assert.equal(observation.status, "passed");
    const result = observation.data.stdoutExcerpt.trim();
    assert.match(result, /^[a-f0-9]{64}$/);
    return result;
  };
  const first = await key();
  assert.equal(await key(), first);
  const keys = [first, await key({ ...scope, attempt: 2 }), await key({ ...scope, round: 2 }),
    await key({ ...scope, branchId: "redo" }), await key(scope, "before"),
    await key(scope, "after", "other"), await key(scope, "after", "repeat", "other")];
  assert.equal(new Set(keys).size, keys.length);
});

it("hashes original stream bytes even when the excerpt cannot represent them", async () => {
  const provider = new CommandEvidenceProvider({
    ...testCommandProvider(), max_output_chars: 1,
    args: ["-e", "process.stdout.write(Buffer.from([97, 255])); process.stderr.write(Buffer.from([254]))"],
  });
  const observation = await provider.capture();
  assert.equal(observation?.status, "passed");
  const hash = (bytes: number[]) => createHash("sha256").update(Buffer.from(bytes)).digest("hex");
  assert.equal(observation.data.stdoutSha256, hash([97, 255]));
  assert.equal(observation.data.stderrSha256, hash([254]));
});
