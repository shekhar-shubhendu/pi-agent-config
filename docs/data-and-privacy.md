# Where data goes

- Check what gets sent out before sharing project data. How long providers and web servers keep data depends on their policies.
- Pi sessions may keep submitted messages, attachments, tool results, and replies.

| Trigger | Destination and content | Local retention |
| --- | --- | --- |
| Chat, including FreeHand | Selected model receives the active context, including recalled text and submitted attachments | Pi session; pruning is not secure deletion |
| Gitleaks guard or Memory scan | Local Gitleaks process receives text for pattern checks | No separate scan history maintained by these extensions |
| LiteLLM discovery and automatic routing | Gateway receives catalog requests; Decisions endpoint gets up to 4,096 characters of request text and choice descriptions; chosen model gets normal context | Catalog on disk; route selection in memory |
| Review launch | Reviewer model receives the target, instructions and files or tool output it inspects | Child runs without session persistence; findings return to parent |
| Advisor (opt-in) | Advisor model gets request, tool digest and assistant output on eligible turns | Notes and usage in parent session |
| Image URL in submitted input | Image host receives a request including path and query; resulting image goes to the chat model | Editor placeholders in memory; submitted images in chat |
| Memory saves, searches and recall | Local SQLite; recalled content can enter chat context | Observations and checkpoints persist until deleted; exports are separate |
| Semantic recall (opt-in) | Local Granite process receives saved titles and summaries, and preview or automatic recall queries. Model setup downloads artifacts separately. | Embeddings persist in the local Memory database. |
| Memory learning, checkpoint drafting or bootstrap | Learner model gets scanned session excerpts or Git index excerpts (deep mode also sends eligible paths) | Approved results in SQLite; automatic capture can save new facts when enabled |

## Before you share project data

- Don’t store credentials or personal information in Memory. Pattern scanning can miss secrets.
- Reviewer runs with your workspace permissions. It is not a sandbox.
- Deleting a Memory entry or pruning context is not secure deletion. See [Memory storage and security](memory.md#storage-security-and-troubleshooting).
