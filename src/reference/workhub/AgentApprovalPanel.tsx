import {useEffect,useRef,useState} from "react";
import {useAuth} from "../../frontend/auth";

const endpoint="/api/local/agent-approvals";
type Item={id:string;state:string;revision:number;resourceId:string;requesterId:string;agentId:string;
  approverId:string;targetVersion:number;paramsJson:string;reason:string;expiresAt:number;decidedBy:string|null;reconciliation:string};
const states:Record<string,string>={initializing:"初期化中",pending:"承認待ち",approved:"承認済み",rejected:"否決",
  revision_required:"修正要求",expired:"期限切れ",executing:"実行中",executed:"実行完了",unknown:"結果不明"};
const recovery:Record<string,string>={
  binding_interrupted:"承認手続きの初期化が未確認です。処理中または中断の可能性があります。",
  decision_interrupted:"決裁記録と承認状態が一致していません。",
  execution_unconfirmed:"実行結果が確定していません。",
  workflow_mismatch:"承認手続きとの整合性を確認できません。",
};
function decode(value:unknown):Item[]{
  if(!value||typeof value!=="object"||!Array.isArray((value as {items?:unknown}).items))throw Error("invalid");
  const items=(value as {items:unknown[]}).items;
  if(items.length>25)throw Error("invalid");
  return items.map(v=>{
    if(!v||typeof v!=="object")throw Error("invalid");
    const x=v as Item;
    if(![x.id,x.state,x.resourceId,x.requesterId,x.agentId,x.approverId,x.paramsJson,x.reason].every(s=>typeof s==="string")||
      !Object.hasOwn(states,x.state)||
      (x.reconciliation!=="consistent"&&!Object.hasOwn(recovery,x.reconciliation))||!Number.isSafeInteger(x.revision)||x.revision<1||
      !Number.isSafeInteger(x.targetVersion)||x.targetVersion<1||!Number.isSafeInteger(x.expiresAt)||
      (x.decidedBy!==null&&typeof x.decidedBy!=="string"))throw Error("invalid");
    return x;
  });
}
export default function AgentApprovalPanel(){
  const auth=useAuth();
  const [open,setOpen]=useState(false),[items,setItems]=useState<Item[]|null>(null);
  const [loading,setLoading]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState("");
  const [failure,setFailure]=useState("");
  const [selection,setSelection]=useState<{item:Item;decision:"approve"|"reject"|"revise"}|null>(null);
  const running=useRef(false),generation=useRef(0);
  const load=async()=>{
    const seq=++generation.current;setLoading(true);setFailure("");
    try{
      const r=await fetch(endpoint,{credentials:"same-origin",cache:"no-store"});
      if(r.status===401){void auth.synchronize();throw Error("session");}
      if(!r.ok)throw Error("read");
      const next=decode(await r.json());
      if(generation.current===seq)setItems(next);
    }catch{if(generation.current===seq){setItems(null);setFailure("承認情報を確認できません。再読み込みしてください。");}}
    finally{if(generation.current===seq)setLoading(false);}
  };
  useEffect(()=>()=>{generation.current++;},[]);
  const decide=async()=>{
    if(!selection||running.current)return;
    const {item,decision}=selection;
    running.current=true;setBusy(true);setMessage("");setFailure("");setSelection(null);
    try{
      const proof=await fetch("/api/auth/csrf",{credentials:"same-origin",cache:"no-store"});
      if(proof.status===401){void auth.synchronize();throw Error("session");}
      if(!proof.ok)throw Error("csrf");
      const {csrfToken}=await proof.json() as {csrfToken?:unknown};
      if(typeof csrfToken!=="string"||!csrfToken)throw Error("csrf");
      const r=await fetch(endpoint+"/"+encodeURIComponent(item.id)+"/decide",{method:"POST",credentials:"same-origin",
        headers:{"content-type":"application/json","x-csrf-token":csrfToken},
        body:JSON.stringify({expectedRevision:item.revision,decision})});
      if(r.status===401){void auth.synchronize();throw Error("session");}
      if(!r.ok)throw Error("decision");
      setMessage("決裁を記録しました。実行は別のAgent要求で行われます。");
      await load();
    }catch{
      await load();
      setFailure("決裁結果を確認できません。操作を繰り返さず、最新の状態を確認してください。");
    }finally{running.current=false;setBusy(false);}
  };
  return <section className="workhub-home-card" id="workhub-agent-approvals" aria-labelledby="agent-approval-title">
    <span className="workhub-card-label">LOCAL REFERENCE / HUMAN APPROVAL</span>
    <h2 id="agent-approval-title">AI操作の承認</h2>
    <p>固定された変更内容と理由を確認して決裁します。承認だけでは業務更新は実行されません。</p>
    {!open?<button className="workhub-secondary-button" type="button" onClick={()=>{setOpen(true);void load();}}>承認一覧を開く</button>:
      <><button className="workhub-secondary-button" type="button" disabled={loading||busy} onClick={()=>{setSelection(null);void load();}}>承認一覧を再読み込み</button>
      {loading&&<p role="status">承認情報を確認しています…</p>}
      {message&&<p role="status">{message}</p>}{failure&&<p role="alert">{failure}</p>}
      {items?.length===0&&!loading&&<p>表示できる承認はありません。</p>}
      {items?.map(item=><article key={item.id} aria-label={"AI操作 "+item.resourceId} className="workhub-notification-item">
        <h3>{item.resourceId}</h3><p>{states[item.state]}</p>
        {item.reconciliation!=="consistent"&&<p role="alert">{recovery[item.reconciliation]} 操作を繰り返さず、対象データ・承認履歴・監査記録を担当者が照合してください。参照ID: {item.id}</p>}
        <dl><dt>申請者 / Agent / 承認者</dt><dd>{item.requesterId} / {item.agentId} / {item.approverId}</dd>
          <dt>対象版 / Proposal版</dt><dd>{item.targetVersion} / {item.revision}</dd>
          <dt>変更内容</dt><dd style={{overflowWrap:"anywhere",whiteSpace:"pre-wrap"}}>{item.paramsJson}</dd>
          <dt>理由</dt><dd style={{overflowWrap:"anywhere"}}>{item.reason}</dd>
          <dt>期限</dt><dd>{new Date(item.expiresAt).toLocaleString("ja-JP")}</dd></dl>
        {item.state==="pending"&&item.reconciliation==="consistent"&&item.expiresAt>Date.now()&&<div>
          {(["approve","reject","revise"] as const).map(d=><button key={d} type="button" disabled={busy||loading||selection!==null}
            className="workhub-secondary-button" onClick={()=>setSelection({item,decision:d})}>
            {d==="approve"?"承認する":d==="reject"?"否決する":"修正を要求する"}</button>)}
        </div>}
      </article>)}
      {selection&&<section aria-label="決裁内容の確認" className="workhub-home-card">
        <h3>決裁内容の確認</h3><p>{selection.item.resourceId} / {selection.decision==="approve"?"承認":selection.decision==="reject"?"否決":"修正要求"}</p>
        <p>{selection.item.paramsJson}</p><p>{selection.item.reason}</p>
        <button type="button" className="workhub-primary-button" disabled={busy} onClick={()=>void decide()}>決裁を確定する</button>
        <button type="button" className="workhub-secondary-button" disabled={busy} onClick={()=>setSelection(null)}>キャンセル</button>
      </section>}</>}
  </section>;
}
