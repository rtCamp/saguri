#!/usr/bin/env python3
"""Install the compiled workspace in isolation and parse all built-in grammars."""
import json,os,shutil,sqlite3,subprocess,tempfile
from pathlib import Path
ROOT=Path(__file__).resolve().parent.parent
OUT=ROOT/'benchmarks/output/final-optimization';OUT.mkdir(parents=True,exist_ok=True)
env={k:v for k,v in os.environ.items() if not k.startswith(('SAGURI_','PROFILE_','PROBE_'))}
with tempfile.TemporaryDirectory(prefix='saguri-native-install-') as scratch:
 directory=Path(scratch);engine=directory/'engine'
 shutil.copytree(ROOT/'dist',engine,ignore=shutil.ignore_patterns('node_modules','.saguri'))
 with (OUT/'production-install.log').open('w') as log:
  subprocess.run(['npm','ci','--omit=dev','--no-audit','--no-fund'],cwd=engine,env=env,stdout=log,stderr=subprocess.STDOUT,check=True)
 source=directory/'input';source.mkdir()
 templates={'js':'export function f{n}() {{return {n};}} f{n}();',
            'ts':'export function f{n}():number {{return {n};}} f{n}();',
            'tsx':'export function F{n}() {{return <div/>;}} F{n}();',
            'py':'def f{n}():\n    return {n}\nf{n}()\n',
            'php':'<?php function f{n}() {{return {n};}} f{n}();'}
 for extension,template in templates.items():
  for n in range(10):(source/f'file{n}.{extension}').write_text(template.format(n=n))
 cli=engine/'packages/cli/src/bin.js';node=shutil.which('node')
 def command(*args):
  result=subprocess.run([node,str(cli),*args,'--json'],cwd=source,env={**env,'SAGURI_CACHE_DIR':str(source/'.saguri/cache')},capture_output=True,text=True,check=True)
  return json.loads(result.stdout)
 doctor=command('doctor');assert all(c['ok'] for c in doctor['checks'])
 report=command('index',str(source),'--workers','4','--source-sha','d4545fb0bf13')
 assert report['discovered']==50 and report['parsed']==50 and not report['failed'] and not report['withSyntaxErrors'] and report['parseWorkers']==4
 with sqlite3.connect(source/'.saguri/graph.sqlite') as db:
  assert not db.execute('PRAGMA foreign_key_check').fetchall()
  languages=dict(db.execute('SELECT lang,count(*) FROM files WHERE lang IS NOT NULL GROUP BY lang'));assert len(languages)==5
  clusters=db.execute('SELECT count(*) FROM clusters').fetchone()[0];assert clusters>0
 export=command('consumer','export','--repo',str(source),'--out','clusters.json')
 contents=json.loads((source/'.saguri/clusters.json').read_text());assert len(contents)==clusters and all(c['members'] and c['fingerprint'] for c in contents)
 command('flow','--repo',str(source),'--export','--out','legacy-clusters.json')
 assert json.loads((source/'.saguri/legacy-clusters.json').read_text())==contents
 assert command('consumer','export','--repo',str(source),'--changed')['items']==[]
 graph_bytes=(source/'.saguri/graph.sqlite').read_bytes()
 selection=('consumer','export','--repo',str(source),'--version','2','--consumer','production-check','--min-members','1','--max-members','120')
 destination=directory/'consumer-data/clusters.ndjson'
 receipt=command(*selection,'--format','ndjson','--out',str(destination));assert receipt['acknowledged'] is False
 records=[json.loads(line) for line in destination.read_text().splitlines()]
 assert records[0]['source_sha']=='d4545fb0bf13' and records[0]['source_sha_verified'] is False
 assert records[0]['saguri_ref']==json.loads((engine/'build-info.json').read_text())['ref']
 assert records[-1]['type']=='complete' and any(r['type']=='cluster' for r in records)
 assert any(r['type']=='cluster' for r in command(*selection,'--changed'))
 command('consumer','ack',str(destination),'--repo',str(source),'--consumer','production-check')
 assert not any(r['type']=='cluster' for r in command(*selection,'--changed'))
 assert graph_bytes==(source/'.saguri/graph.sqlite').read_bytes()
 result={'production_only_install':True,'isolated_compiled_cli':True,'doctor':True,'parseWorkers':report['parseWorkers'],'languages':languages,'parsed':report['parsed'],'clusters':clusters,'consumer_export_verified':True,'consumer_v2_delivery_verified':True}
 (OUT/'production-install.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result))
