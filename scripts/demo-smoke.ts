import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
const commands=[['brief','invoice'],['show','save_invoice'],['refs','save_invoice','--callers'],['trace','submitInvoice'],['path','submitInvoice','notify_accounting'],['impact','notify_accounting'],['hook','invoice_saved'],['entity','--kind','meta'],['flow','submitInvoice'],['consumer','export','--out','clusters.json'],['status','--verify']];
for(const command of [['index','demos/wordpress'],...commands.map((command)=>[...command,'--repo','demos/wordpress']),['index','demos/frappe'],['path','syncInvoice','sync_invoice','--repo','demos/frappe']]){
  const result=spawnSync(process.execPath,['packages/cli/src/bin.ts',...command,'--json'],{encoding:'utf8'});if(result.status!==0)throw new Error(`${command.join(' ')} failed: ${result.stderr}`);JSON.parse(result.stdout);console.log(`ok ${command.join(' ')}`);
}
const exported=JSON.parse(readFileSync('demos/wordpress/.saguri/clusters.json','utf8'));if(!exported.length)throw new Error('empty demo cluster artifact');
