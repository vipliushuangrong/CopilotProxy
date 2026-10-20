// Actual MiMo response shapes with request IDs, timestamps and model anonymized.
export const mimoNullableSSE = `data: {"id":"mimo-sse-fixture","choices":[{"delta":{"content":"","role":"assistant","tool_calls":null,"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-sse-fixture","choices":[{"delta":{"content":"OK","role":null,"tool_calls":null,"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-sse-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":null,"reasoning_content":null},"finish_reason":"stop","index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk","usage":null}

data: {"id":"mimo-sse-fixture","choices":[],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk","usage":{"completion_tokens":2,"prompt_tokens":13,"total_tokens":15,"completion_tokens_details":{"reasoning_tokens":0},"prompt_tokens_details":null}}

data: [DONE]

`;

export const mimoNullableJSON = '{"id":"mimo-json-fixture","choices":[{"finish_reason":"stop","index":0,"message":{"content":"OK","role":"assistant","tool_calls":null}}],"created":12345,"model":"mimo-fixture","object":"chat.completion","usage":{"completion_tokens":2,"prompt_tokens":13,"total_tokens":15,"completion_tokens_details":{"reasoning_tokens":0},"prompt_tokens_details":null}}';

export const mimoNullableToolSSE = String.raw`data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":"","role":"assistant","tool_calls":null,"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":[{"index":0,"id":"call-mimo-fixture","function":{"arguments":"","name":"fixture_echo"},"type":"function"}],"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":[{"index":0,"id":null,"function":{"arguments":"{\"text\": ","name":null},"type":"function"}],"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":[{"index":0,"id":null,"function":{"arguments":"\"","name":null},"type":"function"}],"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":[{"index":0,"id":null,"function":{"arguments":"ok","name":null},"type":"function"}],"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":[{"index":0,"id":null,"function":{"arguments":"\"","name":null},"type":"function"}],"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":[{"index":0,"id":null,"function":{"arguments":"}","name":null},"type":"function"}],"reasoning_content":null},"finish_reason":null,"index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[{"delta":{"content":null,"role":null,"tool_calls":null,"reasoning_content":null},"finish_reason":"tool_calls","index":0}],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk"}

data: {"id":"mimo-tool-fixture","choices":[],"created":12345,"model":"mimo-fixture","object":"chat.completion.chunk","usage":{"completion_tokens":18,"prompt_tokens":103,"total_tokens":121,"completion_tokens_details":{"reasoning_tokens":0},"prompt_tokens_details":null}}

data: [DONE]

`;
