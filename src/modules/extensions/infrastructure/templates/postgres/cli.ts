import { report } from '../../../../../shared/cli/output';
import { coded,usageError } from '../../../../../shared/domain/codes';
import { CliError } from '../../../../../shared/domain/errors';
import { remote } from '../../../../../shared/infrastructure/process';
import type { Config } from '../../../../config/application/config';
import { extensionProject } from '../../../application/stateful';
import { dumpInventory,dumpInventoryScript,restoreScript,runBackup } from './backups';
import { physicalRestoreScript,removeRecoveryScript } from './pgbackrest';
import { readerCommands,runReaderCommand } from './reader-commands';
import { size } from './readers';
import { checkStorage,s3Service } from './s3';
export const postgresCliOperations={remote,runBackup,checkStorage};
const noBackup=(app:string)=>coded('E_INVALID_FILE',`PostgreSQL backup is not configured for ${app}`,{hint:'Add spec.backup to its App file, then deploy it: docs/postgres.md#backup-configuration'});

export async function run(c:Config,command:string,args:string[]) {
 const allowed:Record<string,string[]>={backup:[],backups:[],restore:['--id','--database','--recovery','--target-time'],'check-backup':[],recoveries:[],'remove-recovery':['--recovery'],...readerCommands};
 const app=c.instance?.name??'postgres',help=`Run 2srv app ${app} help`;
 const readOnly=['backups','recoveries','readers'].includes(command),options:Record<string,string>={};let apply=false;
 if(!Object.hasOwn(allowed,command))throw coded('E_UNKNOWN_COMMAND',`Unknown postgres app command ${command}`,{hint:help});
 for(let i=0;i<args.length;i++) {
  const flag=args[i];
  if(flag==='--apply'&&!apply&&!readOnly){apply=true;continue;}
  if(flag in options||flag==='--apply'&&apply)throw usageError(`${flag} is given twice`,help);
  if(!allowed[command].includes(flag))throw usageError(`${command} has no option ${flag}`,help);
  if(!args[i+1]||args[i+1].startsWith('-'))throw usageError(`${flag} needs a value`,help);
  options[flag]=args[++i];
 }
 if(Object.hasOwn(readerCommands,command))return runReaderCommand(c,command,options['--node'],apply);
 let script:string|undefined;
 if(command==='backup'&&!c.extensions.postgres?.backup)throw noBackup(app);
 if(command==='backups') {
  const engine=c.extensions.postgres?.backup?.engine;
  if(!engine)throw noBackup(app);
  script=engine==='dump'?dumpInventoryScript(c):`docker exec --user postgres ${extensionProject(c,'postgres')} pgbackrest --stanza=main --output=json info`;
 }
 if(command==='check-backup')script=physicalRestoreScript(c,{name:'drill',check:true});
 if(command==='restore') {
  if(options['--database']&&(options['--recovery']||options['--target-time']))throw usageError('Choose logical --database or physical --recovery, not both',help);
  if(!options['--database']&&c.extensions.postgres?.backup?.engine==='dump')throw usageError('A dump is restored into a new database: use --id BACKUP_ID --database NEW_NAME',`Ids: 2srv app ${app} backups`);
  script=options['--database']?restoreScript(c,options['--id']??'',options['--database']):physicalRestoreScript(c,{name:options['--recovery']??'',id:options['--id'],targetTime:options['--target-time']});
 }
 if(command==='remove-recovery')script=removeRecoveryScript(c,options['--recovery']??'');
 if(command==='recoveries')script=`docker ps -a --filter label=io.2server.owner=${c.name} --filter label=io.2server.recovery=true --filter name=^/${extensionProject(c,'recovery')}- --format '{{json .}}'`;
 if(!readOnly&&!apply){console.log(`${command} ${app}: pass --apply to execute`);return;}
 const s3=s3Service(c);
 // pgBackRest's inventory can succeed while the storage refuses the key.
 if(s3&&command==='backups')await postgresCliOperations.checkStorage(c,'deployed','list');
 try {
  if(command==='backups'&&c.extensions.postgres?.backup?.engine==='dump') {
   const backups=dumpInventory(await postgresCliOperations.remote(c,script!));
   report({backups});
   for(const line of backups.length?backups.map(b=>`${b.id}  ${size(b.bytes)}`):[`No finished backup yet. Create one: 2srv app ${app} backup --apply`])console.log(line);
   return;
  }
  console.log(command==='backup'?await postgresCliOperations.runBackup(c):await postgresCliOperations.remote(c,script!));
 } catch(error) {
  // A failed tool does not say why, so ask the storage: it names a refused key or a missing bucket.
  if(s3&&['backup','restore','check-backup'].includes(command))
   await postgresCliOperations.checkStorage(c,'deployed',command==='backup'?'write':'list')
    .catch(reason=>{throw reason instanceof CliError&&reason.code==='E_BACKUP'?reason:error;});
  throw error;
 }
}
