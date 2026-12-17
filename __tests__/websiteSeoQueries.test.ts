import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

// Explicit opt-in; all fixture data lives in a temporary table and transaction.
const database = process.env.WEBSITE_ANALYTICS_TEST_DATABASE_URL;
test.skipIf(!database)("SEO queries isolate production search visits and order link-assisted conversions",()=>{
 const summary=readFileSync(new URL("../server/src/website_seo_summary.sql",import.meta.url),"utf8");
 const landings=readFileSync(new URL("../server/src/website_seo_landings.sql",import.meta.url),"utf8");
 const sql=`BEGIN;
 CREATE TEMP TABLE website_analytics_events (id serial, session_id text, hostname text, occurred_at bigint, event_name text, path text, source text, utm_medium text, metadata jsonb default '{}');
 INSERT INTO website_analytics_events(session_id,hostname,occurred_at,event_name,path,source,utm_medium,metadata) VALUES
 ('organic','example.org',100,'pageview','/blog/','google',NULL,'{}'),
 ('organic','example.org',110,'internal_link_click','/blog/','google',NULL,'{"placement":"body","target_path":"/services/"}'),
 ('organic','example.org',115,'contact_submit','/contact/','Google',NULL,'{}'),
 ('organic','example.org',120,'contact_submit','/contact/','Google',NULL,'{}'),
 ('before','example.org',100,'pageview','/','Bing','organic','{}'),
 ('before','example.org',110,'contact_submit','/contact/','Bing','organic','{}'),
 ('before','example.org',120,'internal_link_click','/','Bing','organic','{"placement":"body"}'),
 ('paid','example.org',100,'pageview','/','Google','cpc','{}'),
 ('paid','example.org',110,'internal_link_click','/','Google','cpc','{"placement":"navigation"}'),
 ('staging','staging.example.org',100,'pageview','/','Google',NULL,'{}'),
 ('staging','staging.example.org',110,'contact_submit','/','Google',NULL,'{}'),
 ('old','example.org',1,'pageview','/','Google',NULL,'{}');
 PREPARE summary(bigint) AS ${summary};
 CREATE TEMP TABLE summary (visits, converted, clicks, assisted) AS EXECUTE summary(90);
 DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM summary WHERE visits=2 AND converted=2 AND clicks=2 AND assisted=1) THEN RAISE EXCEPTION 'Incorrect SEO totals'; END IF;
 END $$;
 PREPARE landings(bigint) AS ${landings};
 CREATE TEMP TABLE landings (path, visits, converted) AS EXECUTE landings(90);
 DO $$ BEGIN
 IF (SELECT SUM(visits) FROM landings) <> 2 OR (SELECT SUM(converted) FROM landings) <> 2 THEN RAISE EXCEPTION 'Incorrect landing conversions'; END IF;
 END $$;
 ROLLBACK;`;
 const result=spawnSync("psql",[database!,"-X","-q","-v","ON_ERROR_STOP=1"],{input:sql,encoding:"utf8"});
 expect(result.stderr).toBe("");expect(result.status).toBe(0);
});
