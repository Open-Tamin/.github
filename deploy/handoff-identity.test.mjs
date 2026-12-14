import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
test("new approval rows use canonical decimal strings; historical malformed WORM evidence remains unchanged",()=>{
 const db=new DatabaseSync(":memory:");
 try{
  for(const file of ["0001_handoff.sql","0002_handoff_worm.sql","0003_handoff_artifact_kind.sql"])db.exec(readFileSync(new URL("./migrations/"+file,import.meta.url),"utf8"));
  const insert=db.prepare("INSERT INTO handoff_approvals(source_sha,workflow_sha,run_id,run_attempt,expires_at,evidence_ref,artifact_kind) VALUES(?,?,?,?,?,?,?)");
  const row=(id,attempt)=>insert.run("a".repeat(40),"b".repeat(40),id,attempt,1797259999,"fixture","release-build");
  row("123","1.0");
  db.exec(readFileSync(new URL("./migrations/0004_canonical_run_identity.sql",import.meta.url),"utf8"));
  assert.equal(db.prepare("SELECT run_attempt FROM handoff_approvals").get().run_attempt,"1.0");
  for(const [id,attempt] of [["124","1.0"],["124","01"],["124","0"],["124",""],["124","1e1"],["124.0","1"],["0","1"]])assert.throws(()=>row(id,attempt),/noncanonical run identity/);
  row("123","1");assert.equal(db.prepare("SELECT count(*) AS n FROM handoff_approvals").get().n,2);
 }finally{db.close();}
});
