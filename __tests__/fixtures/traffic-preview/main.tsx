import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { WebsiteTrafficPanel, type WebsiteAnalyticsReport } from "../../../src/components/WebsiteTrafficPanel";
import "../../../src/components/AdminAnalyticsDashboard.css";
import "./preview.css";

const sample: WebsiteAnalyticsReport = {
  days: 28, visitors: 147, visits: 182, pageviews: 391, conversions: 7, filtered_submissions: 2,
  bounce_rate: 42.4, average_visit_seconds: 93, views_per_visit: 2.1, conversion_rate: 3.8,
  daily: Array.from({length: 28}, (_, i) => ({date: `2026-10-${String(i+1).padStart(2,"0")}`, visitors: i+1, visits: i+2, pageviews: (i*17)%35, conversions: i%7===0?1:0})),
  top_pages: [{label:"/services/ai-agent-development/",count:91,visitors:43}],
  landing_pages: [], sources: [], conversions_by_source: [], conversions_by_landing_page: [],
  campaigns: [], devices: [], browsers: [], operating_systems: [], countries: [{label:"US",count:95,visitors:80}], events: [],
  seo: {search_visits:42,search_converting_visits:3,body_link_clicks:19,link_assisted_converting_visits:2,
    search_landing_pages:[{label:"/blog/build-vs-buy/",visits:23,conversions:2,conversion_rate:8.7}],
    internal_links:[{source_path:"/blog/build-vs-buy/",target_path:"/services/ai-agent-development/",clicks:12,visits:9}]
  }
};
function Preview() {
 const [mode,setMode]=useState("loading"); const [days,setDays]=useState(28);
 useEffect(()=>{
  const observer=new PerformanceObserver(list=>{
   const monitor=document.querySelector("#layout-shifts")!;
   const entries=list.getEntries() as (PerformanceEntry & {value:number;hadRecentInput:boolean})[];
   const score=entries.filter(e=>!e.hadRecentInput).reduce((sum,e)=>sum+e.value,0);
   monitor.setAttribute("data-last-shifts", JSON.stringify(entries.map(e=>({value:e.value,recent:e.hadRecentInput,sources:(e as any).sources?.map((s:any)=>({tag:s.node?.parentElement?.className,previous:s.previousRect,current:s.currentRect}))}))));
   monitor.setAttribute("data-score",String(Number(monitor.getAttribute("data-score")||0)+score));
  });
  observer.observe({type:"layout-shift",buffered:true}); return()=>observer.disconnect();
 },[]);
 const report=mode==="loading"||mode==="error"?undefined:mode==="empty"?{...sample,seo:{...sample.seo!,search_landing_pages:[],internal_links:[]},daily:[],countries:[],top_pages:[]}:sample;
 return <><aside className="preview-controls"><strong>Preview · simulated data</strong>{["loading","loaded","empty","error","refreshing"].map(v=><button key={v} onClick={()=>setMode(v)}>{v}</button>)}<button onClick={()=>{setMode("loading");setTimeout(()=>setMode("loaded"),1500)}}>Delayed load</button><span id="layout-shifts" data-score="0">Layout monitor</span></aside><main className="analytics-content"><WebsiteTrafficPanel report={report} loading={mode==="loading"} updating={mode==="refreshing"} error={mode==="error"?new Error("offline"):undefined} days={days} onDaysChange={value=>{setDays(value);setMode("refreshing");setTimeout(()=>setMode("loaded"),1500)}}/></main></>;
}
createRoot(document.getElementById("root")!).render(<Preview/>);
