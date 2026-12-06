import {AIProviderError} from "./provider";
import type {DecisionProvider,DecisionRequest,DecisionChoice,DecisionDefinition,RuleResult} from "./decision";

export const inquiryChoices=["incident","account","billing","other"] as const;
export type InquiryChoice=typeof inquiryChoices[number];
export const inquiryDefinition:DecisionDefinition<InquiryChoice>={
  decisionId:"workhub.inquiry.category",version:1,choices:inquiryChoices,
  policy:{risk:"read",threshold:0.75,minimumLead:0.25,autoChoices:["incident","account","billing"]}
};
export const localInquiryProviderId="local-score",localInquiryModelId="local-score-v1";
const features:Record<InquiryChoice,readonly RegExp[]>={
  incident:[/障害|outage|incident/u,/エラー|error/u,/停止|unavailable/u,/接続できない|connection failed/u],
  account:[/アカウント|account/u,/パスワード|password/u,/ログイン|login|sign in/u,/認証|authentication/u],
  billing:[/請求|billing/u,/支払|payment/u,/領収書|receipt/u,/金額|invoice/u],
  other:[/使い方|how to/u,/営業時間|opening hours/u,/案内|guidance/u,/一般質問|general question/u]
};
export function inquirySafetyRule(text:string):RuleResult<InquiryChoice>{
  const value=text.normalize("NFKC").toLowerCase();
  if(/情報漏洩|情報漏えい|不正アクセス|security breach|data breach/u.test(value)||
    (/全社員|全社|全ユーザー|all employees|all users/u.test(value)&&
      /障害|停止|ログインできない|outage|unavailable|cannot log in/u.test(value)))
    return {kind:"review"};
  return {kind:"undecided"};
}
/** Heuristic bounded weights, not a learned model or calibrated probability.
 * Presence rather than repetition is scored; no storage or network. */
export function createLocalInquiryProvider():DecisionProvider{
  return {async decide<C extends string>(r:DecisionRequest<C>,signal:AbortSignal):Promise<readonly DecisionChoice<C>[]>{
    if(signal.aborted)throw new AIProviderError("timeout");
    if(r.decisionId!==inquiryDefinition.decisionId||r.version!==1||r.model!==localInquiryModelId||
      r.choices.length!==inquiryChoices.length||r.choices.some((c,i)=>c!==inquiryChoices[i]))
      throw new AIProviderError("invalid_request");
    const value=r.input.normalize("NFKC").toLowerCase();
    const weights=inquiryChoices.map(c=>1+4*features[c].filter(f=>f.test(value)).length);
    const total=weights.reduce((sum,w)=>sum+w,0);
    return r.choices.map((choice,i)=>({choice,probability:weights[i]/total}));
  }};
}
