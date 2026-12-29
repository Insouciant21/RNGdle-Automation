import assert from "node:assert/strict";
import test from "node:test";
import { buildPoemMessages, generatePoem, renderPoem, selectPoemWords, validatePoemSelection } from "../src/poem.js";

const wordBank = [
  { id: "MOUNTAIN_0", word: "mountain", variants: ["mountains"], badgeId: "MOUNTAIN", category: "word" },
  { id: "HELIUM_0", word: "rise", variants: ["rises", "rising"], badgeId: "HELIUM", category: "word" },
  { id: "MOUNTAIN_5", word: "!", variants: [], badgeId: "MOUNTAIN", category: "punct" },
  { id: "OTHER_0", word: "mountain", variants: [], badgeId: "OTHER", category: "word" },
];
const bank = { number: 123456, badges: [{ id: "MOUNTAIN", label: "Mountain", description: "A peak", isScoring: false }], wordBank };
const approvedReview = { understandable: true, naturalEnglish: true, coherentImage: true, meaning: "Mountains rise upward.", problems: [] };
const completion = (value) => ({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(value) } }] });

const config = { llm: { model: "@cf/deepseek-ai/deepseek-v4.1-flash-1214", timeoutMs: 1000, maxTokens: 16384, maxAttempts: 3, thinking: "max" } };

test("poem prompt contains the complete bank, allowed variants, and non-scoring badge words", () => {
  const messages = buildPoemMessages(bank);
  const data = JSON.parse(messages[1].content);
  assert.deepEqual(data.wordBank, wordBank);
  assert.deepEqual(data.wordsFromBadges[0].tileIds, ["MOUNTAIN_0", "MOUNTAIN_5"]);
  assert.match(messages[0].content, /Each tile ID may be used only once/);
});

test("validation enforces tile budget, unique IDs, and exact allowed forms", () => {
  for (const tiles of [[], Array.from({ length: 11 }, () => ({ id: "MOUNTAIN_0" })), [{ id: "missing" }], [{ id: "MOUNTAIN_0" }, { id: "MOUNTAIN_0", variant: "mountains" }], [{ id: "HELIUM_0", variant: "rose" }], [{ id: "MOUNTAIN_0", variant: null }]]) {
    assert.throws(() => validatePoemSelection({ tiles }, wordBank));
  }
  assert.equal(validatePoemSelection({ tiles: [{ id: "MOUNTAIN_0" }, { id: "OTHER_0" }] }, wordBank).length, 2);
  assert.equal(renderPoem([{ id: "MOUNTAIN_0", variant: "mountains" }, { id: "HELIUM_0" }, { id: "MOUNTAIN_5" }], wordBank), "mountains rise!");
});

test("Workers AI binding receives strict JSON schemas, reasoning_effort and AbortSignal timeout", async () => {
  const calls = [];
  const ai = {
    run: async (model, inputs, options) => {
      calls.push({ model, inputs, options });
      const reviewing = inputs.messages[0].content.includes("strict English poetry editor");
      return completion(reviewing ? approvedReview : { words: ["mountains", "rise"] });
    },
  };
  const result = await generatePoem({ llm: { ...config.llm, gatewayId: "rngdle-automation", ai } }, bank);
  assert.equal(result.text, "mountains rise");
  assert.equal(result.model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.model, "@cf/deepseek-ai/deepseek-v4.1-flash-1214");
    assert.equal(call.inputs.stream, true);
    assert.equal(call.inputs.response_format.type, "json_schema");
    assert.equal(call.inputs.response_format.json_schema.strict, true);
    assert.equal(call.inputs.max_completion_tokens, 16384);
    assert.equal(call.inputs.reasoning_effort, "max");
    assert.equal(call.options.signal instanceof AbortSignal, true);
    assert.deepEqual(call.options.tags, ["rngdle-poem"]);
    assert.deepEqual(call.options.gateway, { id: "rngdle-automation", skipCache: true });
  }
  assert.deepEqual(calls[0].inputs.response_format.json_schema.schema.required, ["words"]);
  assert.deepEqual(calls[1].inputs.response_format.json_schema.schema.required.sort(), ["coherentImage", "meaning", "naturalEnglish", "problems", "understandable"]);

  await generatePoem({ llm: { ...config.llm, thinking: "disabled", maxTokens: 2048, ai } }, bank);
  assert.equal(calls.at(-2).inputs.reasoning_effort, "none");
  assert.equal(calls.at(-2).inputs.max_completion_tokens, 2048);
  assert.equal(calls.at(-2).inputs.thinking, undefined);

  await generatePoem({ llm: { ...config.llm, model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", ai } }, bank);
  assert.equal(calls.at(-2).inputs.reasoning_effort, undefined);

  // Without gatewayId (e.g. local unit fixtures) no gateway option is passed.
  assert.equal(calls.at(-2).options.gateway, undefined);
});

test("non-choice responses only fall back when choices array is absent, never masking truncation", async () => {
  let calls = 0;
  const ai = {
    run: async (_model, inputs) => {
      calls++;
      if (inputs.messages[0].content.includes("strict English poetry editor")) {
        return { response: approvedReview };
      }
      return { response: { words: ["mountain"] } };
    },
  };
  assert.equal((await generatePoem({ llm: { ...config.llm, ai } }, bank)).text, "mountain");

  const truncated = {
    run: async () => ({
      choices: [{ finish_reason: "length", message: { content: '{"words":["mountain"]}' } }],
      response: '{"words":["mountain"]}',
    }),
  };
  await assert.rejects(generatePoem({ llm: { ...config.llm, ai: truncated } }, bank), /incomplete or refused/);
});

test("streaming responses assemble only final content across chunk boundaries and ignore reasoning", async () => {
  const sseBody = (chunks, tail = "") => new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const piece of chunks) controller.enqueue(encoder.encode(piece));
      controller.close(tail);
    },
  });
  const splitBody = (value, finish = "stop") => {
    const raw = JSON.stringify(value);
    const lines = [
      'data: {"choices":[{"delta":{"reasoning_content":"Thinking about secret words..."}}]}\n\n',
      `data: ${JSON.stringify({ choices: [{ delta: { content: raw.slice(0, 9) } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: raw.slice(9) } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    // Split mid-line to exercise partial SSE buffering
    return sseBody([lines.slice(0, 73), lines.slice(73)]);
  };
  const ai = {
    run: async (_model, { messages }) =>
      splitBody(messages[0].content.includes("strict English poetry editor") ? approvedReview : { words: ["mountains", "rise"] }),
  };
  const result = await generatePoem({ llm: { ...config.llm, ai } }, bank);
  assert.equal(result.text, "mountains rise");

  const truncatedStream = { run: async () => splitBody({ words: ["mountain"] }, "length") };
  await assert.rejects(generatePoem({ llm: { ...config.llm, ai: truncatedStream } }, bank), /after 3 attempts/);
});

test("SSE error events and abrupt EOF fail as transport errors without burning content retries", async () => {
  const sseStream = (events) => new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const event of events) controller.enqueue(encoder.encode(event));
      controller.close();
    },
  });

  let errorCalls = 0;
  const errorEventAi = {
    run: async () => {
      errorCalls++;
      return sseStream([
        `data: ${JSON.stringify({ error: { code: 1001, message: "quota secret body" } })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    },
  };
  await assert.rejects(generatePoem({ llm: { ...config.llm, ai: errorEventAi } }, bank), (error) => {
    assert.match(error.message, /LLM request failed/);
    assert.doesNotMatch(error.message, /quota secret body/);
    return true;
  });
  assert.equal(errorCalls, 1);

  let partialErrorCalls = 0;
  const partialThenErrorAi = {
    run: async () => {
      partialErrorCalls++;
      return sseStream([
        `data: ${JSON.stringify({ choices: [{ delta: { content: '{"words":["mountain"]}' } }] })}\n\n`,
        `data: ${JSON.stringify({ error: { message: "upstream disconnected" } })}\n\n`,
      ]);
    },
  };
  await assert.rejects(generatePoem({ llm: { ...config.llm, ai: partialThenErrorAi } }, bank), /LLM request failed/);
  assert.equal(partialErrorCalls, 1);

  let eofCalls = 0;
  const abruptEofAi = {
    run: async () => {
      eofCalls++;
      return sseStream([`data: ${JSON.stringify({ choices: [{ delta: { content: '{"words":["mountain"]}' } }] })}\n\n`]);
    },
  };
  await assert.rejects(generatePoem({ llm: { ...config.llm, ai: abruptEofAi } }, bank), /LLM request failed/);
  assert.equal(eofCalls, 1);

  let malformedCalls = 0;
  const malformedSseAi = {
    run: async () => {
      malformedCalls++;
      return sseStream(["data: {not-json}\n\n"]);
    },
  };
  await assert.rejects(generatePoem({ llm: { ...config.llm, ai: malformedSseAi } }, bank), /LLM request failed/);
  assert.equal(malformedCalls, 1);
});

test("Workers AI HTTP status comes from binding lastRequestHttpStatusCode and is reset per request", async () => {
  let calls = 0;
  const ai = {
    lastRequestHttpStatusCode: 200,
    run: async function () {
      calls++;
      if (calls === 1) {
        this.lastRequestHttpStatusCode = 402;
        throw new Error("402: quota exhausted with secret details");
      }
      // Simulate a non-HTTP failure where workerd does not overwrite the status;
      // the binding helper must have cleared it before calling run.
      assert.equal(this.lastRequestHttpStatusCode, null);
      throw new Error("network socket closed");
    },
  };
  await assert.rejects(generatePoem(config, bank, { client: ai }), (error) => {
    assert.match(error.message, /^LLM request failed \(HTTP 402\)/);
    assert.doesNotMatch(error.message, /quota|secret/);
    return true;
  });
  await assert.rejects(generatePoem(config, bank, { client: ai }), (error) => {
    assert.match(error.message, /^LLM request failed; check model ID/);
    return true;
  });
  assert.equal(calls, 2);
});

test("invalid model output is repaired within a bounded number of attempts", async () => {
  let attempts = 0;
  const ai = { run: async (_model, { messages }) => {
    if (messages[0].content.includes("strict English poetry editor")) return completion(approvedReview);
    attempts++;
    if (attempts === 2) assert.match(messages.at(-1).content, /unavailable word/);
    return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ words: [attempts === 1 ? "invented" : "mountain"] }) } }] };
  } };
  assert.equal((await generatePoem(config, bank, { client: ai })).text, "mountain");
  assert.equal(attempts, 2);
  ai.run = async () => ({ choices: [{ finish_reason: "length", message: { content: "{}" } }] });
  await assert.rejects(generatePoem(config, bank, { client: ai }), /after 3 attempts/);
});

test("provider errors and missing bindings fail safely without leaking secrets", async () => {
  const failing = { run: async () => { throw Object.assign(new Error("Authorization: Bearer PRIVATE_KEY"), { status: 503 }); } };
  await assert.rejects(generatePoem(config, bank, { client: failing }), (error) => {
    assert.match(error.message, /LLM request failed \(HTTP 503\)/);
    assert.doesNotMatch(error.message, /PRIVATE_KEY/);
    return true;
  });
  await assert.rejects(generatePoem({ llm: config.llm }, bank), /Workers AI binding AI is not available/);
});

test("legal but meaningless poems are rejected and regenerated with concrete feedback", async () => {
  let generations = 0, reviews = 0;
  const ai = { run: async (_model, { messages }) => {
    if (messages[0].content.includes("strict English poetry editor")) {
      reviews++;
      assert.equal(messages.length, 2);
      assert.deepEqual(Object.keys(JSON.parse(messages[1].content)), ["poem"]);
      return completion(reviews === 1 ? { ...approvedReview, naturalEnglish: false, problems: ["Singular subject mountain requires rises."] } : approvedReview);
    }
    generations++;
    if (generations === 2) {
      const feedback = JSON.parse(messages.at(-1).content);
      assert.equal(feedback.rejectedCandidate, "mountain rise");
      assert.match(feedback.feedback, /requires rises/);
    }
    return completion({ words: [generations === 2 ? "mountains" : "mountain", "rise"] });
  } };
  const result = await generatePoem(config, bank, { client: ai });
  assert.equal(result.text, "mountains rise");
  assert.equal(result.qualityVersion, 1);
  assert.equal(generations, 2);
  assert.equal(reviews, 2);
});

test("failed, malformed, and contradictory reviews never yield a submit-ready poem", async () => {
  for (const review of [null, {}, { ...approvedReview, understandable: "true" }, { ...approvedReview, meaning: "" }, { ...approvedReview, coherentImage: false }, { ...approvedReview, problems: ["Word salad"] }]) {
    let calls = 0;
    const ai = { run: async (_model, { messages }) => {
      calls++;
      return completion(messages[0].content.includes("strict English poetry editor") ? review : { words: ["mountain"] });
    } };
    await assert.rejects(generatePoem(config, bank, { client: ai }), /after 3 attempts/);
    assert.equal(calls, 6);
  }
});

test("review transport failure stops generation without accepting the candidate", async () => {
  let calls = 0;
  const ai = { run: async () => {
    if (++calls === 1) return completion({ words: ["mountain"] });
    throw Object.assign(new Error("secret provider body"), { status: 503 });
  } };
  await assert.rejects(generatePoem(config, bank, { client: ai }), /LLM request failed \(HTTP 503\)/);
  assert.equal(calls, 2);
});

test("readable words map to official IDs with exact forms and distinct tile allocation", () => {
  const tiles = selectPoemWords({ words: ["mountains", "rise", "!"] }, wordBank);
  assert.equal(renderPoem(tiles, wordBank), "mountains rise!");
  assert.equal(renderPoem(selectPoemWords({ words: ["Mountain", "Rise"] }, wordBank), wordBank), "mountain rise");
  assert.equal(selectPoemWords({ words: ["mountain", "mountain"] }, wordBank).length, 2);
  for (const words of [[], ["  "], ["invented"], ["rise", "rise"], ["mountain rise"], [null], Array(11).fill("mountain")]) {
    assert.throws(() => selectPoemWords({ words }, wordBank));
  }
  const overlapping = [
    { id: "A", word: "rise", variants: ["rises"] },
    { id: "B", word: "rise", variants: [] },
  ];
  assert.deepEqual(selectPoemWords({ words: ["rise", "rises"] }, overlapping), [{ id: "B" }, { id: "A", variant: "rises" }]);
});
