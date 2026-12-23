use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Protocol version we claim to speak. MCP is still evolving; this matches
/// the version the reference clients were using at time of writing. Servers
/// that don't support exactly this version usually negotiate down.
pub const PROTOCOL_VERSION: &str = "2025-06-18";

/// Most `tools/list` pages followed for one server. A server that paginates
/// hands out its catalogue a page at a time, and only the first used to be
/// read; this bounds one that never stops handing out cursors. Past it the
/// aggregate keeps only `MAX_TOOLS_PER_SERVER` anyway.
pub const MAX_TOOL_PAGES: usize = 10;

/// Longest a `tools/call` may run while the server keeps reporting progress
/// on it. Each `notifications/progress` for the call restarts its usual
/// per-request timeout, so a long tool that says it's still working isn't
/// cut off at 30 s — but one that reports forever still is, here.
pub const MAX_TOOL_CALL_TIME: std::time::Duration = std::time::Duration::from_secs(10 * 60);

// ---------- JSON-RPC 2.0 framing ----------
//
// Requests / notifications are built with `serde_json::json!(...)` in the
// HTTP client rather than dedicated structs — the on-wire shape is small
// enough that the literal is easier to read than a type. Only the response
// side is strongly typed because we have to pattern-match on `result` vs
// `error`.

#[derive(Debug, Deserialize)]
pub struct JsonRpcResponse {
    #[allow(dead_code)]
    pub jsonrpc: Option<String>,
    // `id` is only read when a transport has to pair replies to pending
    // requests (stdio did). Streamable-HTTP is one-POST-one-reply so we
    // don't inspect it, but keep the field for Debug output.
    #[allow(dead_code)]
    #[serde(default)]
    pub id: Option<Value>,
    #[serde(default)]
    pub result: Option<Value>,
    #[serde(default)]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[allow(dead_code)]
    #[serde(default)]
    pub data: Option<Value>,
}

// ---------- MCP-specific payloads ----------

#[derive(Debug, Deserialize)]
pub struct InitializeResult {
    #[serde(default, rename = "protocolVersion")]
    pub protocol_version: Option<String>,
    #[serde(default, rename = "serverInfo")]
    pub server_info: Option<ServerInfo>,
}

#[derive(Debug, Deserialize)]
pub struct ServerInfo {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ListToolsResult {
    #[serde(default)]
    pub tools: Vec<McpToolRaw>,
    /// Where the next page starts, when there is one.
    #[serde(default, rename = "nextCursor")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct McpToolRaw {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// JSON-Schema describing the tool's expected arguments. Forwarded to
    /// the LLM verbatim — the model uses it to construct valid tool calls.
    /// Optional because a few servers omit it; we default to an empty
    /// object schema in that case.
    #[serde(default, rename = "inputSchema")]
    pub input_schema: Option<Value>,
}

// ---------- Public result shape (serialized to the frontend) ----------

/// What the Settings UI gets back from "Test connection". `ok` is true only
/// when the handshake *and* the tools/list call both succeed. On failure,
/// `error` carries a human-readable reason.
#[derive(Debug, Serialize, Clone)]
pub struct McpTestResult {
    pub ok: bool,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub protocol_version: Option<String>,
    pub tools: Vec<McpTool>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Clone)]
pub struct McpTool {
    pub name: String,
    pub description: Option<String>,
}

impl McpTestResult {
    pub fn failure(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            server_name: None,
            server_version: None,
            protocol_version: None,
            tools: Vec::new(),
            error: Some(msg.into()),
        }
    }
}

// ---------- Tools used inside chat ----------

/// One tool exposed to the model during a chat turn. Aggregated across every
/// enabled MCP server before the chat request is built. `qualified_name` is
/// the name the model sees — server name + a separator + the raw tool name
/// — so two servers can both expose a `search` tool without colliding. The
/// `server_id` lets the dispatcher route a tool call back to the right
/// server without re-parsing the qualified name.
#[derive(Debug, Clone, Serialize)]
pub struct McpToolDef {
    pub server_id: String,
    pub server_name: String,
    pub name: String,
    pub qualified_name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}

/// Frontend-mirrored attachment shape — see `src/types.ts` for the
/// authoritative definition. Built-in tools can produce attachments
/// alongside their textual result (e.g. the `pdf` tool returns a PDF the
/// user can preview / save); these flow through the chat-stream layer
/// onto the assistant message rather than into the model's tool-result
/// context (the model is text-only). MCP servers can also produce image
/// attachments — see the `attachments` field on [`McpCallResult`].
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Attachment {
    /// "image" | "text" | "file" — must match the TS union.
    pub kind: String,
    pub name: String,
    pub mime: String,
    /// base64 (no `data:` prefix) for image / file; plain text for text.
    pub data: String,
    /// Raw base64 of the original bytes — required for PDFs so the
    /// frontend's `PdfPreview` can hand the bytes to pdfjs without an
    /// extra round-trip. Optional to stay schema-compatible with the
    /// pre-existing TS shape.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

/// Outcome of a single `tools/call`. `content_text` is the human/model-
/// readable string concatenated from every text block in the MCP response,
/// embedded text files among them, with a short note for any other content
/// (image, resource link), or the structured result when there is none of
/// these — so the model always gets *something* to read. `is_error` mirrors the MCP
/// `isError` field; we still return Ok at the Rust layer because a tool
/// failure isn't a transport failure — the model is supposed to see the
/// error message and react.
///
/// `attachments` carries any files the tool produced — the built-in
/// `pdf::create` tool's PDF, or image content returned by an MCP server.
/// They're forwarded to the frontend on the `tool_result` stream event
/// and end up attached to
/// the assistant message; they do **not** get fed back to the model as
/// part of the tool-result text (the model can't read PDFs anyway).
#[derive(Debug, Clone, Serialize, Default)]
pub struct McpCallResult {
    pub content_text: String,
    pub is_error: bool,
    #[serde(default)]
    pub attachments: Vec<Attachment>,
}

#[derive(Debug, Deserialize)]
pub struct CallToolResult {
    // An explicit `null` for either is an empty one: some servers write out
    // every field.
    #[serde(default, deserialize_with = "crate::providers::null_as_empty")]
    pub content: Vec<CallToolContent>,
    #[serde(default, rename = "structuredContent")]
    pub structured_content: Option<Value>,
    #[serde(default, rename = "isError", deserialize_with = "crate::providers::null_as_empty")]
    pub is_error: bool,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CallToolContent {
    Text {
        text: String,
    },
    Image {
        data: String,
        #[serde(default, rename = "mimeType")]
        mime_type: Option<String>,
    },
    Resource {
        #[serde(default)]
        resource: Option<Value>,
    },
    /// Spec content types we don't render inline but must still acknowledge.
    Audio {
        #[serde(default, rename = "mimeType")]
        mime_type: Option<String>,
    },
    #[serde(rename = "resource_link")]
    ResourceLink {
        #[serde(default)]
        uri: Option<String>,
        #[serde(default)]
        name: Option<String>,
    },
    /// Anything else. A unit variant discards the payload, so the assembler
    /// emits a breadcrumb rather than silence — a tool whose entire result is
    /// an unhandled type used to come back as empty text with `is_error:
    /// false`, which reads to the model as "the tool returned nothing".
    #[serde(other)]
    Unknown,
}
