import assert from "node:assert/strict";
import {createRequire} from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import {env} from "@huggingface/transformers";
const require=createRequire(import.meta.url);
const ortRequire=createRequire(require.resolve("onnxruntime-node"));
const tar=ortRequire("tar");
const spawn=require("cross-spawn");
const root=await fs.mkdtemp(path.join(os.tmpdir(),"roundset-compat-"));
try {
  await fs.mkdir(path.join(root,"out"));
  await fs.writeFile(path.join(root,"fixture.txt"),"roundset");
  await tar.c({cwd:root,file:path.join(root,"fixture.tar")},["fixture.txt"]);
  await tar.x({cwd:path.join(root,"out"),file:path.join(root,"fixture.tar")});
  assert.equal(await fs.readFile(path.join(root,"out","fixture.txt"),"utf8"),"roundset");
  assert.equal(spawn.sync(process.execPath,["-e","process.stdout.write('ok')"],{encoding:"utf8"}).stdout,"ok");
  assert.ok((await sharp({create:{width:2,height:2,channels:3,background:"white"}}).png().toBuffer()).length);
  assert.ok(env);
  assert.equal(sharp.versions.sharp,"0.35.5");
  assert.equal(typeof ortRequire("onnxruntime-node").InferenceSession.create,"function");
  if(process.platform==="win32"){
    const bin=path.join(root,"batch bin");
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin,"echo-args.cjs"),"process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    await fs.writeFile(path.join(bin,"roundset-echo.cmd"),'@echo off\r\nnode "%~dp0echo-args.cjs" %*\r\n');
    const args=["hello world","literal&value","100%","plain"];
    const child=spawn.sync(path.join(bin,"roundset-echo.cmd"),args,{encoding:"utf8",windowsHide:true,cwd:root});
    assert.ifError(child.error);
    assert.equal(child.status,0,child.stderr);
    assert.deepEqual(JSON.parse(child.stdout),args);
    const pathKey=Object.keys(process.env).find(k=>k.toUpperCase()==="PATH")??"Path";
    const pathEnv={...process.env,[pathKey]:bin+path.delimiter+(process.env[pathKey]??"")};
    const byName=spawn.sync("roundset-echo",["path resolution"],{encoding:"utf8",windowsHide:true,cwd:root,env:pathEnv});
    assert.ifError(byName.error);
    assert.equal(byName.status,0,byName.stderr);
    assert.deepEqual(JSON.parse(byName.stdout),["path resolution"]);
    console.log("Windows batch argument and PATH resolution checks passed");
  }
  console.log("Native and archive compatibility checks passed:",process.platform,process.arch);
} finally {await fs.rm(root,{recursive:true,force:true});}
