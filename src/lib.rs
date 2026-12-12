//! Node-API boundary only. Agent execution and lifecycle stay in acp-rs.
use acp_rs::{
    Agent, AgentKind, InteractionResponse, Session, Turn, TurnControl, schema::ContentBlock,
};
use acp_rs_bindings as common;
use napi::{bindgen_prelude::*, threadsafe_function::ThreadsafeFunction};
use napi_derive::napi;
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;

fn sdk_error(error: acp_rs::Error) -> napi::Error {
    napi::Error::from_reason(format!(
        "ACP_RS_ERROR:{}",
        json!({"native": error, "message": error.to_string()})
    ))
}
fn value<T: Serialize>(input: T) -> napi::Result<Value> {
    serde_json::to_value(input).map_err(|e| napi::Error::from_reason(e.to_string()))
}
// A weak JS handle does not keep an idle Node process alive. The owning native
// connection drops callbacks at shutdown; the queue is bounded.
type InteractionCallback =
    ThreadsafeFunction<Value, Promise<Value>, Value, Status, false, true, 64>;

#[napi]
pub async fn spawn_agent(
    options: Value,
    callback: Option<InteractionCallback>,
    tool_callback: Option<InteractionCallback>,
    prompt_callback: Option<InteractionCallback>,
    before_callback: Option<InteractionCallback>,
    after_callback: Option<InteractionCallback>,
) -> napi::Result<NativeAgent> {
    let mut builder = common::builder(options).map_err(sdk_error)?;
    let decision = |callback: InteractionCallback| {
        let callback = Arc::new(callback);
        move |request: acp_rs::ToolRequest| {
            let callback = callback.clone();
            async move {
                let failed = |_| acp_rs::Error::Io("tool callback failed".into());
                callback
                    .call_async(common::value(request)?)
                    .await
                    .map_err(failed)?
                    .await
                    .map_err(failed)
            }
        }
    };
    if let Some(callback) = before_callback {
        let run = decision(callback);
        builder = builder.before_tool(move |request| {
            let result = run(request);
            async move { common::tool_decision(result.await?) }
        });
    }
    if let Some(callback) = after_callback {
        let run = decision(callback);
        builder = builder.after_tool(move |request| {
            let result = run(request);
            async move { common::tool_decision(result.await?) }
        });
    }
    if let Some(callback) = prompt_callback {
        let callback = Arc::new(callback);
        builder = builder.before_prompt(move |blocks| {
            let callback = callback.clone();
            async move {
                let answer = callback
                    .call_async(common::value(blocks)?)
                    .await
                    .map_err(|_| acp_rs::Error::PromptRejected)?
                    .await
                    .map_err(|_| acp_rs::Error::PromptRejected)?;
                common::filter_result(answer)
            }
        });
    }
    if let Some(callback) = tool_callback {
        let callback = Arc::new(callback);
        builder = builder.on_tool_fallible(move |event| {
            let callback = callback.clone();
            async move {
                let result = async { callback.call_async(value(event)?).await?.await }.await;
                if let Err(error) = result {
                    eprintln!("acp-ts: tool observer failed: {}", error.reason);
                    return Err(());
                }
                Ok(())
            }
        });
    }
    if let Some(callback) = callback {
        let callback = Arc::new(callback);
        builder = builder.on_interaction(move |request| {
            let callback = callback.clone();
            async move {
                let input = common::interaction(&request);
                let answer = async { callback.call_async(input).await?.await }.await;
                let answer = match answer {
                    Ok(answer) => answer,
                    Err(error) => {
                        return InteractionResponse::Error(acp_rs::Error::Io(format!(
                            "JavaScript interaction callback failed: {}",
                            error.reason
                        )));
                    }
                };
                common::interaction_response(&request, answer)
            }
        });
    }
    Ok(NativeAgent {
        inner: builder.spawn().await.map_err(sdk_error)?,
    })
}

#[napi]
pub fn agents() -> Value {
    json!(
        AgentKind::ALL
            .iter()
            .map(|kind| json!({"id":kind.id(),"name":kind.name()}))
            .collect::<Vec<_>>()
    )
}
#[napi]
pub async fn install_agent(name: String, offline: bool) -> napi::Result<Value> {
    let kind: AgentKind = name.parse().map_err(sdk_error)?;
    let info = if offline {
        kind.install_offline().await
    } else {
        kind.install().await
    }
    .map_err(sdk_error)?;
    Ok(
        json!({"agent":info.agent.id(),"version":info.version,"launcher":info.launcher,"cached":info.cached}),
    )
}

#[napi]
pub struct NativeLifecycle {
    events: Mutex<acp_rs::LifecycleEvents>,
}
#[napi]
impl NativeLifecycle {
    #[napi]
    pub async fn next_event(&self) -> napi::Result<Value> {
        value(self.events.lock().await.next().await.map_err(sdk_error)?)
    }
}

#[napi]
pub struct NativeAgent {
    inner: Agent,
}
#[napi]
impl NativeAgent {
    #[napi]
    pub fn lifecycle(&self) -> NativeLifecycle {
        NativeLifecycle {
            events: Mutex::new(self.inner.lifecycle()),
        }
    }
    #[napi]
    pub fn get(&self, field: String) -> napi::Result<Value> {
        common::agent_field(&self.inner, &field).map_err(sdk_error)
    }
    #[napi]
    pub fn snapshot(&self) -> napi::Result<Value> {
        Ok(common::agent_snapshot(&self.inner))
    }
    #[napi]
    pub fn stderr(&self) -> String {
        self.inner.stderr()
    }
    #[napi]
    pub async fn session(&self, options: Value) -> napi::Result<NativeSession> {
        Ok(NativeSession {
            inner: self
                .inner
                .session_with(common::session_options(options).map_err(sdk_error)?)
                .await
                .map_err(sdk_error)?,
        })
    }
    #[napi]
    pub async fn resume(&self, id: String, options: Value) -> napi::Result<NativeSession> {
        Ok(NativeSession {
            inner: self
                .inner
                .resume_with_options(id, common::session_options(options).map_err(sdk_error)?)
                .await
                .map_err(sdk_error)?,
        })
    }
    #[napi]
    pub async fn list_sessions(
        &self,
        cwd: Option<String>,
        cursor: Option<String>,
    ) -> napi::Result<Value> {
        value(
            self.inner
                .list_sessions(cwd.map(Into::into), cursor)
                .await
                .map_err(sdk_error)?,
        )
    }
    #[napi]
    pub async fn authenticate(&self, method: String) -> napi::Result<Value> {
        value(self.inner.authenticate(method).await.map_err(sdk_error)?)
    }
    #[napi]
    pub async fn shutdown(&self) -> napi::Result<()> {
        self.inner.shutdown().await.map_err(sdk_error)
    }
}

#[napi]
pub struct NativeSession {
    inner: Session,
}
#[napi]
impl NativeSession {
    #[napi]
    pub fn get(&self, field: String) -> napi::Result<Value> {
        common::session_field(&self.inner, &field).map_err(sdk_error)
    }
    #[napi]
    pub fn id(&self) -> String {
        self.inner.id().to_string()
    }
    #[napi]
    pub fn snapshot(&self) -> napi::Result<Value> {
        Ok(common::session_snapshot(&self.inner))
    }
    #[napi]
    pub fn models(&self) -> napi::Result<Value> {
        value(self.inner.models().map_err(sdk_error)?)
    }
    #[napi]
    pub async fn prompt(&self, input: String, collect_tools: bool) -> napi::Result<Value> {
        let reply = if collect_tools {
            self.inner.prompt_with_tools(input).await
        } else {
            self.inner.prompt(input).await
        }
        .map_err(sdk_error)?;
        Ok(
            json!({"text":reply.text,"stopReason":reply.response.stop_reason,"response":reply.response,"toolCalls":reply.tool_calls,"hookStats":reply.hook_stats}),
        )
    }
    #[napi]
    pub async fn start(
        &self,
        input: String,
        queue: bool,
        collect_tools: bool,
    ) -> napi::Result<NativeTurn> {
        let turn = if queue && collect_tools {
            self.inner.enqueue_with_tools(input).await
        } else if collect_tools {
            self.inner.start_with_tools(input).await
        } else if queue {
            self.inner.enqueue(input).await
        } else {
            self.inner.start(input).await
        }
        .map_err(sdk_error)?;
        Ok(NativeTurn::new(turn))
    }
    #[napi]
    pub async fn start_blocks(
        &self,
        input: Value,
        queue: bool,
        collect_tools: bool,
    ) -> napi::Result<NativeTurn> {
        let blocks: Vec<ContentBlock> = serde_json::from_value(input)
            .map_err(|e| sdk_error(acp_rs::Error::InvalidConfig(e.to_string())))?;
        let turn = if queue && collect_tools {
            self.inner.enqueue_blocks_with_tools(blocks).await
        } else if queue {
            self.inner.enqueue_blocks(blocks).await
        } else if collect_tools {
            self.inner.start_blocks_with_tools(blocks).await
        } else {
            self.inner.start_blocks(blocks).await
        }
        .map_err(sdk_error)?;
        Ok(NativeTurn::new(turn))
    }
    #[napi]
    pub async fn compact(&self) -> napi::Result<NativeTurn> {
        Ok(NativeTurn::new(
            self.inner.compact().await.map_err(sdk_error)?,
        ))
    }
    #[napi]
    pub async fn command(&self, name: String, args: String) -> napi::Result<NativeTurn> {
        Ok(NativeTurn::new(
            self.inner.command(&name, &args).await.map_err(sdk_error)?,
        ))
    }
    #[napi]
    pub async fn set_model(&self, model: String) -> napi::Result<()> {
        self.inner.set_model(model).await.map_err(sdk_error)
    }
    #[napi]
    pub async fn set_mode(&self, mode: String) -> napi::Result<Value> {
        self.inner.set_mode(mode).await.map_err(sdk_error)
    }
    #[napi]
    pub async fn set_thinking_effort(&self, effort: String) -> napi::Result<()> {
        self.inner
            .set_thinking_effort(effort)
            .await
            .map_err(sdk_error)
    }
    #[napi]
    pub async fn set_approval_mode(&self, mode: String) -> napi::Result<()> {
        self.inner.set_approval_mode(mode).await.map_err(sdk_error)
    }
    #[napi]
    pub async fn set_config(&self, id: String, value: String) -> napi::Result<Value> {
        self.inner.set_config(id, value).await.map_err(sdk_error)
    }
    #[napi]
    pub async fn cancel(&self) -> napi::Result<()> {
        self.inner.cancel().await.map_err(sdk_error)
    }
    #[napi]
    pub async fn cancel_all(&self) -> napi::Result<()> {
        self.inner.cancel_all().await.map_err(sdk_error)
    }
    #[napi]
    pub async fn clear_queue(&self) {
        self.inner.clear_queue().await
    }
    #[napi]
    pub async fn close(&self) -> napi::Result<()> {
        self.inner.close().await.map_err(sdk_error)
    }
}

#[napi]
pub struct NativeTurn {
    control: TurnControl,
    reader: Mutex<common::EventReader>,
}
impl NativeTurn {
    fn new(turn: Turn) -> Self {
        Self {
            control: turn.control(),
            reader: Mutex::new(common::EventReader::new(turn)),
        }
    }
}
#[napi]
impl NativeTurn {
    #[napi]
    pub fn id(&self) -> String {
        self.control.id().to_string()
    }
    #[napi]
    pub fn state(&self) -> napi::Result<Value> {
        value(self.control.state())
    }
    #[napi]
    pub fn hook_stats(&self) -> napi::Result<Value> {
        value(self.control.hook_stats())
    }
    #[napi]
    pub fn tool_calls(&self) -> napi::Result<Value> {
        value(self.control.tool_calls())
    }
    #[napi]
    pub async fn result(&self) -> napi::Result<Value> {
        Ok(common::outcome(
            self.control.result().await.map_err(sdk_error)?,
        ))
    }
    #[napi]
    pub async fn cancel(&self) -> napi::Result<()> {
        self.control.cancel().await.map_err(sdk_error)
    }
    #[napi]
    pub async fn steer(&self, input: String) -> napi::Result<Value> {
        self.control.steer(input).await.map_err(sdk_error)
    }
    #[napi]
    pub async fn next_event(&self) -> napi::Result<Option<Value>> {
        let mut reader = self
            .reader
            .try_lock()
            .map_err(|_| sdk_error(acp_rs::Error::Busy))?;
        reader.next_event().await.map_err(sdk_error)
    }
    #[napi]
    pub async fn next_events(&self) -> napi::Result<Vec<Value>> {
        let mut reader = self
            .reader
            .try_lock()
            .map_err(|_| sdk_error(acp_rs::Error::Busy))?;
        reader.next_events().await.map_err(sdk_error)
    }
}
