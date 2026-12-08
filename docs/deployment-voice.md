# Deployment speech

A deployment can supply speech without a member voice key. Leave `DEPLOYMENT_VOICE` unset for
optional, self-hosted operation. Members' explicit account connections, Space copies (including
an empty copy), and bot voice choices retain precedence. A broken member connection is not
silently replaced with an operator-paid one. Device speech continues to run on the device.

The existing call session still sends a recognized utterance through the normal thread/run path,
then speaks its reply. Reasoning keeps its selected connection, tools and approvals.

## Configure

Set `DEPLOYMENT_VOICE` as secret server configuration, a JSON object with:

```json
{
  "provider": "voice-provider-id",
  "connection": {
    "plaintext": "FAKE_SERVER_API_KEY",
    "ttsModel": "speech-model-id",
    "sttModel": "recognition-model-id"
  },
  "voiceId": "voice-id"
}
```

`connection` uses the existing voice connection fields: `plaintext`, `ttsModel`, `sttModel`, and
optional `baseUrl`, `sttBaseUrl`, `sttApiKey`. Endpoint fields require valid HTTP(S) URLs and a
provider that supports custom endpoints; unsupported fields are rejected so consent names the
actual recipient. Compatible connections require the main server URL; a separate recognition key
requires its own recognition URL. Startup reuses the provider credential serializer for endpoint,
key and effective model validation. Embedded URL credentials, blocked destinations and keyed public
HTTP are rejected before speech is advertised. Private endpoints require
`MCP_ALLOW_PRIVATE_ENDPOINT=true` at startup and dispatch. Fixed recognition models are validated by
the provider descriptor. Configure a provider-side spend limit; upload byte limits do not bound
audio duration.

Endpoint/private-network restrictions remain in force. Keep server keys
out of account settings, client configuration, repository files and logs. Use a dedicated speech
service key, separate from reasoning credentials. No provider purchase or key retrieval is automated.

All operator-funded speech checks the member's recorded consent for the actual operation's
recipient and current disclosure version in that Space before dispatch.
Web, Electron and mobile ask through their voice disclosure. Automatic messaging voice-note
transcription leaves the attachment without a transcript when that consent is absent.
