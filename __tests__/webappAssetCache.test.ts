import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source=readFileSync(new URL("../public/sw.js",import.meta.url),"utf8");
function worker(response:Response) {
 const listeners:Record<string,(event:any)=>void>={};
 const puts:unknown[]=[];const deletions:string[]=[];const requests:unknown[]=[];
 const caches={
  match:async()=>undefined,
  keys:async()=>["ida-pwa-v1","ida-pwa-v2","unrelated-app"],
  delete:async(name:string)=>{deletions.push(name);return true},
  open:async()=>({addAll:async()=>{},put:async(...args:unknown[])=>{puts.push(args)}}),
 };
 runInNewContext(source,{
  URL,caches,
  self:{location:{origin:"https://app.example.org"},addEventListener:(name:string,fn:any)=>{listeners[name]=fn},skipWaiting(){},clients:{claim:async()=>{}}},
  fetch:async(...args:unknown[])=>{requests.push(args);return response},
 });
 return {listeners,puts,deletions,requests};
}

test("uncached scripts bypass cached failed responses and cache valid JavaScript",async()=>{
 const w=worker(new Response("export default 1",{headers:{"Content-Type":"application/javascript"}}));let result:Promise<Response>;
 w.listeners.fetch({request:{url:"https://app.example.org/assets/chunk.js",method:"GET",mode:"cors",destination:"script"},respondWith(p:Promise<Response>){result=p}});
 expect((await result!).status).toBe(200);await Promise.resolve();
 expect(w.requests[0]).toEqual([expect.anything(),{cache:"reload"}]);expect(w.puts).toHaveLength(1);
});

test("does not cache a successful HTML fallback as a script",async()=>{
 const w=worker(new Response("<html>old shell</html>",{headers:{"Content-Type":"text/html"}}));let result:Promise<Response>;
 w.listeners.fetch({request:{url:"https://app.example.org/assets/chunk.js",method:"GET",mode:"cors",destination:"script"},respondWith(p:Promise<Response>){result=p}});
 await result!;await Promise.resolve();expect(w.puts).toHaveLength(0);
});

test("offline cache upgrades preserve caches belonging to other applications",async()=>{
 const w=worker(new Response());let done:Promise<unknown>;
 w.listeners.activate({waitUntil(p:Promise<unknown>){done=p}});await done!;
 expect(w.deletions).toEqual(["ida-pwa-v1","ida-pwa-v2"]);
});
