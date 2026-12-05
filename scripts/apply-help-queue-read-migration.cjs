const {createHash}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {Client}=require('pg');

const migration='20261205090000_help_queue_read';
const sql=fs.readFileSync(path.join(__dirname,'..','prisma','migrations',migration,'migration.sql'),'utf8');
const checksum=createHash('sha256').update(sql).digest('hex');
const expectedChecksum='09a0559f9a7629192510f23f41b8b15e6fd18e83ef3137ba7f906e11b4f074d1';
const demand=(condition,message)=>{if(!condition)throw new Error(message);};

async function apply(client,mode='apply'){
  demand(['apply','check','verify'].includes(mode),'Unsupported migration action');
  demand(checksum===expectedChecksum,'HelpQueueRead migration file checksum differs');
  const writing=mode==='apply';
  await client.query(writing?'BEGIN':'BEGIN READ ONLY');
  try{
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='15s'");
    await client.query('SET LOCAL search_path=public,pg_catalog');
    if(writing) await client.query('SELECT pg_advisory_xact_lock(181932, 0)');
    const saved=(await client.query('SELECT checksum FROM "HelpSchemaVersion" WHERE id=$1',[migration])).rows[0];
    const present=(await client.query('SELECT to_regclass($1) IS NOT NULL AS present',['public."HelpQueueRead"'])).rows[0].present;
    demand(Boolean(saved)===present,'HelpQueueRead table and migration ledger disagree');
    demand(!saved||saved.checksum===checksum,'HelpQueueRead migration checksum differs');
    demand(mode!=='verify'||present,'HelpQueueRead migration has not been applied');
    if(!present&&mode==='check'){
      const {allowed}=(await client.query(`SELECT has_schema_privilege('public','CREATE')
        AND has_table_privilege('public."User"','REFERENCES')
        AND has_table_privilege('public."HelpTicket"','REFERENCES')
        AND has_table_privilege('public."HelpSchemaVersion"','INSERT') AS allowed`)).rows[0];
      demand(allowed,'Insufficient permissions to apply HelpQueueRead migration');
      await client.query('COMMIT');
      return {ok:true,migration,checksum,action:'pending'};
    }
    if(!present) await client.query(sql);

    const columns=(await client.query(`
      SELECT column_name,data_type,is_nullable,column_default FROM information_schema.columns
      WHERE table_schema='public' AND table_name='HelpQueueRead' ORDER BY ordinal_position`)).rows;
    demand(columns.length===3&&columns.every((column,index)=>column.column_name===['userId','ticketId','lastReadSequence'][index]
      &&column.data_type==='integer'&&column.is_nullable==='NO'&&column.column_default===(index===2?'0':null)),
    'Unexpected HelpQueueRead columns');
    const constraints=(await client.query(`
      SELECT conname,pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conrelid='public."HelpQueueRead"'::regclass`)).rows;
    const definitions=new Map(constraints.map(row=>[row.conname,row.definition]));
    demand(definitions.get('HelpQueueRead_pkey')==='PRIMARY KEY ("userId", "ticketId")'
      &&definitions.get('HelpQueueRead_lastReadSequence_check')==='CHECK (("lastReadSequence" >= 0))'
      &&definitions.get('HelpQueueRead_userId_fkey')==='FOREIGN KEY ("userId") REFERENCES "User"(id) ON UPDATE CASCADE ON DELETE CASCADE'
      &&definitions.get('HelpQueueRead_ticketId_fkey')==='FOREIGN KEY ("ticketId") REFERENCES "HelpTicket"(id) ON UPDATE CASCADE ON DELETE CASCADE',
    'Unexpected HelpQueueRead constraints');
    const index=(await client.query(`
      SELECT indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='HelpQueueRead' AND indexname='HelpQueueRead_ticketId_idx'`)).rows[0];
    demand(index?.indexdef.endsWith(' USING btree ("ticketId")'),'HelpQueueRead ticket index is missing');
    if(!saved) await client.query('INSERT INTO "HelpSchemaVersion" (id,checksum) VALUES ($1,$2)',[migration,checksum]);
    await client.query('COMMIT');
    return {ok:true,migration,checksum,action:saved?'verified':'applied'};
  }catch(error){
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main(){
  const target=process.env.HELP_MIGRATION_TARGET;
  demand(['dev','prod'].includes(target)&&process.env.DB_ACCEPT_DATA_LOSS==='0','Explicit migration target and data-loss guard are required');
  if(target==='prod') demand(process.env.NODE_ENV==='production'&&process.env.DB_INIT_MODE==='verify-production',
    'Production runtime and database initialization guards are required');
  const mode=process.argv[2]??'apply';
  demand(process.argv.length<=3,'Only one migration action is supported');
  let url;
  try{url=new URL(process.env.DATABASE_URL);}catch{throw new Error('Invalid database URL');}
  const database=decodeURIComponent(url.pathname.slice(1));
  const expectedDatabase=target==='prod'?'LeaderAPI':'LeaderAPI_dev';
  demand(database===expectedDatabase&&process.env.HELP_MIGRATION_DATABASE_CONFIRM===database,'Database does not match the confirmed migration target');
  const client=new Client({connectionString:url.toString()});
  await client.connect();
  try{
    const connected=(await client.query('SELECT current_database() AS database')).rows[0].database;
    demand(connected===database,'Connection resolved to a different database');
    console.log(JSON.stringify(await apply(client,mode)));
  }finally{await client.end();}
}

module.exports={apply};
if(require.main===module) main().catch(error=>{
  console.error('[help queue read migration]',error.code??error.message);
  process.exitCode=1;
});
