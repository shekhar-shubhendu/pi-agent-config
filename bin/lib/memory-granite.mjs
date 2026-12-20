import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { AutoModel, AutoTokenizer, env } from "@huggingface/transformers";

// Model, artifact pins and encoding choices match Claude-Mem 09b6292f7.
const { model, repo, revision, files } = JSON.parse(readFileSync(new URL("./memory-granite.json", import.meta.url), "utf8"));
const modelPath = join(import.meta.dirname, "models");
for (const [file, digest] of Object.entries(files)) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(modelPath, repo, file))) hash.update(chunk);
  if (hash.digest("hex") !== digest) throw new Error("Granite model files do not match the pinned release. Run setup again.");
}
const dimensions = 384;
const maxTokens = 512;
env.localModelPath = modelPath;
env.allowLocalModels = true;
env.allowRemoteModels = false;
env.useFSCache = false;
const tokenizer = await AutoTokenizer.from_pretrained(repo, { local_files_only: true });
const encoder = await AutoModel.from_pretrained(repo, {
  local_files_only: true, dtype: "q8",
  session_options: { intraOpNumThreads: Math.max(1, Math.floor(cpus().length / 2)) },
});
async function embed(inputs) {
  const vectors = [];
  for (let start = 0; start < inputs.length; start += 4) {
    const texts = inputs.slice(start, start + 4);
    const batch = tokenizer(texts, { padding: true, truncation: true, max_length: maxTokens });
    const [rows, width] = batch.input_ids.dims;
    if (width === maxTokens && tokenizer.sep_token_id != null) {
      for (let row = 0; row < rows; row++) {
        const last = row * width + width - 1;
        if (batch.attention_mask.data[last] === 1n) batch.input_ids.data[last] = BigInt(tokenizer.sep_token_id);
      }
    }
    const { last_hidden_state: hidden } = await encoder(batch);
    if (rows !== texts.length || hidden.dims.length !== 3 || hidden.dims[0] !== rows ||
      hidden.dims[1] !== width || hidden.dims[2] !== dimensions || hidden.data.length !== rows * width * dimensions) {
      throw new Error("Unexpected Granite output shape");
    }
    for (let row = 0; row < rows; row++) {
      const offset = row * width * dimensions;
      vectors.push(Array.from(hidden.data.subarray(offset, offset + dimensions)));
    }
  }
  return vectors;
}
console.log(JSON.stringify({ modelKey: `${model}:${revision}:q8:cls:512:title-summary:l2-f32:v1`, dimensions }));
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, inputs } = JSON.parse(line);
  if (!Number.isSafeInteger(id) || !Array.isArray(inputs) || inputs.length < 1 || inputs.length > 8 ||
    inputs.some(text => typeof text !== "string" || !text || text.length > 32_768)) throw new Error("Invalid embedding request");
  console.log(JSON.stringify({ id, vectors: await embed(inputs) }));
}
