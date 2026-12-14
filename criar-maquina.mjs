// Cria a máquina grátis da produção na Oracle (Always Free, Ampere), tentando de novo enquanto faltar vaga.
// Uso (no PC):  node tooling/oracle/criar-maquina.mjs ver      mostra máquinas, rede e limites
//               node tooling/oracle/criar-maquina.mjs tentar   uma tentativa (a tarefa do Windows chama a cada 5 min)
//               node tooling/oracle/criar-maquina.mjs micro    cria a máquina AMD Micro grátis (nexo-tentador), que fica
//                                                              tentando 24 h no lugar do PC (cron a cada 5 min)
// Lê %USERPROFILE%\.oci\nexo.json (user, tenancy, fingerprint, region, keyFile); a chave privada nunca sai do PC.
// Resultado em %USERPROFILE%\.oci\nexo-maquina.txt (IP quando der certo) e histórico em nexo-tentativas.log.
// Só usa recursos Always Free: A1.Flex até o limite da conta, disco de 100 GB, rede com IP público.
import { createHash, createSign } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

const DIR = join(homedir(), '.oci');
const cfg = JSON.parse(readFileSync(join(DIR, 'nexo.json'), 'utf8'));
const KEY = readFileSync(join(DIR, cfg.keyFile), 'utf8');
const SSH = readFileSync(join(homedir(), '.ssh', 'nexo-producao.pub'), 'utf8').trim();
const NAME = 'nexo-producao';
const TASK = 'NEXO - criar maquina Oracle';
const IAAS = `https://iaas.${cfg.region}.oraclecloud.com/20160918`;
const IDENTITY = `https://identity.${cfg.region}.oraclecloud.com/20160918`;
const C = cfg.tenancy; // compartimento raiz
const SIZES = [{ ocpus: 2, memoryInGBs: 12 }, { ocpus: 1, memoryInGBs: 6 }];

const log = (msg) => { const line = `${new Date().toISOString()} ${msg}`; console.log(line); appendFileSync(join(DIR, 'nexo-tentativas.log'), line + '\n'); };

async function oci(method, url, body) {
  const u = new URL(url);
  const date = new Date().toUTCString();
  const headers = { date, host: u.host };
  const names = ['(request-target)', 'host', 'date'];
  let data;
  if (body !== undefined) {
    data = JSON.stringify(body);
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(data));
    headers['x-content-sha256'] = createHash('sha256').update(data).digest('base64');
    names.push('x-content-sha256', 'content-type', 'content-length');
  }
  const target = `${method.toLowerCase()} ${u.pathname}${u.search}`;
  const text = names.map((n) => `${n}: ${n === '(request-target)' ? target : headers[n]}`).join('\n');
  const sig = createSign('RSA-SHA256').update(text).sign(KEY, 'base64');
  headers.authorization = `Signature version="1",keyId="${cfg.tenancy}/${cfg.user}/${cfg.fingerprint}",algorithm="rsa-sha256",headers="${names.join(' ')}",signature="${sig}"`;
  const res = await fetch(url, { method, headers, body: data });
  const out = await res.text();
  const json = out ? JSON.parse(out) : null;
  if (!res.ok) { const e = new Error(`${res.status} ${json?.code ?? ''}: ${json?.message ?? out}`); e.status = res.status; e.code = json?.code; throw e; }
  return json;
}
const q = (o) => new URLSearchParams(o).toString();
const alive = (list) => list.filter((x) => !['TERMINATED', 'TERMINATING'].includes(x.lifecycleState));

async function network() {
  let vcn = alive(await oci('GET', `${IAAS}/vcns?${q({ compartmentId: C })}`))[0];
  if (!vcn) {
    log('criando a rede (VCN)');
    vcn = await oci('POST', `${IAAS}/vcns`, { compartmentId: C, cidrBlocks: ['10.0.0.0/16'], displayName: 'nexo-rede', dnsLabel: 'nexo' });
    for (let i = 0; i < 30 && vcn.lifecycleState !== 'AVAILABLE'; i++) { await sleep(2000); vcn = await oci('GET', `${IAAS}/vcns/${vcn.id}`); }
  }
  let igw = alive(await oci('GET', `${IAAS}/internetGateways?${q({ compartmentId: C, vcnId: vcn.id })}`))[0];
  if (!igw) {
    log('criando a saída para a internet');
    igw = await oci('POST', `${IAAS}/internetGateways`, { compartmentId: C, vcnId: vcn.id, isEnabled: true, displayName: 'nexo-internet' });
  }
  const rt = await oci('GET', `${IAAS}/routeTables/${vcn.defaultRouteTableId}`);
  if (!rt.routeRules.some((r) => r.networkEntityId === igw.id)) {
    log('ligando a rota para a internet');
    await oci('PUT', `${IAAS}/routeTables/${rt.id}`, { routeRules: [...rt.routeRules, { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: igw.id }] });
  }
  let subnet = alive(await oci('GET', `${IAAS}/subnets?${q({ compartmentId: C, vcnId: vcn.id })}`)).find((s) => !s.prohibitPublicIpOnVnic);
  if (!subnet) {
    log('criando a sub-rede pública');
    subnet = await oci('POST', `${IAAS}/subnets`, { compartmentId: C, vcnId: vcn.id, cidrBlock: '10.0.0.0/24', displayName: 'nexo-publica', dnsLabel: 'publica', prohibitPublicIpOnVnic: false });
    for (let i = 0; i < 30 && subnet.lifecycleState !== 'AVAILABLE'; i++) { await sleep(2000); subnet = await oci('GET', `${IAAS}/subnets/${subnet.id}`); }
  }
  return subnet;
}

async function image() {
  const list = await oci('GET', `${IAAS}/images?${q({ compartmentId: C, operatingSystem: 'Canonical Ubuntu', operatingSystemVersion: '24.04', shape: 'VM.Standard.A1.Flex', sortBy: 'TIMECREATED', sortOrder: 'DESC' })}`);
  const img = list.find((i) => !/Minimal/i.test(i.displayName)) ?? list[0];
  if (!img) throw new Error('imagem Ubuntu 24.04 para Ampere não encontrada');
  return img;
}

async function publicIp(instanceId) {
  const atts = await oci('GET', `${IAAS}/vnicAttachments?${q({ compartmentId: C, instanceId })}`);
  for (const a of atts) { if (a.vnicId) { const v = await oci('GET', `${IAAS}/vnics/${a.vnicId}`); if (v.publicIp) return v.publicIp; } }
  return null;
}

async function existing() {
  return alive(await oci('GET', `${IAAS}/instances?${q({ compartmentId: C })}`)).find((i) => i.displayName === NAME);
}

function done(inst, ip) {
  const msg = `Máquina ${NAME} ${inst.lifecycleState}${ip ? ` - IP ${ip}` : ' - IP ainda não saiu'}`;
  writeFileSync(join(DIR, 'nexo-maquina.txt'), `${msg}\n${new Date().toLocaleString('pt-BR')}\n`);
  log(msg);
  if (ip && process.platform === 'win32') {
    execFile('schtasks', ['/Change', '/TN', TASK, '/Disable'], () => {});
    execFile('msg', ['*', `NEXO: a máquina da Oracle foi criada (IP ${ip}). Avise o Claude.`], () => {});
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ver() {
  const ads = await oci('GET', `${IDENTITY}/availabilityDomains?${q({ compartmentId: C })}`);
  console.log('Domínios:', ads.map((a) => a.name).join(', '));
  console.log('Máquinas:', alive(await oci('GET', `${IAAS}/instances?${q({ compartmentId: C })}`)).map((i) => `${i.displayName} ${i.lifecycleState} ${i.shape}`).join('; ') || 'nenhuma');
  console.log('Redes:', alive(await oci('GET', `${IAAS}/vcns?${q({ compartmentId: C })}`)).map((v) => `${v.displayName} ${v.lifecycleState}`).join('; ') || 'nenhuma');
  const img = await image();
  console.log('Imagem:', img.displayName);
}

async function tentar() {
  let inst = await existing();
  if (inst) { done(inst, await publicIp(inst.id)); return; }
  const ad = (await oci('GET', `${IDENTITY}/availabilityDomains?${q({ compartmentId: C })}`))[0].name;
  const subnet = await network();
  const img = await image();
  for (const size of SIZES) {
    try {
      inst = await oci('POST', `${IAAS}/instances`, {
        availabilityDomain: ad, compartmentId: C, displayName: NAME, shape: 'VM.Standard.A1.Flex', shapeConfig: size,
        sourceDetails: { sourceType: 'image', imageId: img.id, bootVolumeSizeInGBs: 100 },
        createVnicDetails: { subnetId: subnet.id, assignPublicIp: true },
        metadata: { ssh_authorized_keys: SSH },
      });
      log(`criada com ${size.ocpus} OCPU / ${size.memoryInGBs} GB; esperando ligar`);
      for (let i = 0; i < 60 && inst.lifecycleState !== 'RUNNING'; i++) { await sleep(5000); inst = await oci('GET', `${IAAS}/instances/${inst.id}`); }
      done(inst, await publicIp(inst.id));
      return;
    } catch (e) {
      if (/capacity/i.test(e.message)) { log(`sem vaga (${size.ocpus} OCPU / ${size.memoryInGBs} GB)`); continue; }
      if (e.status === 429) { log('a Oracle pediu para esperar (muitas tentativas)'); return; }
      throw e;
    }
  }
  // Sem vaga na grande: tenta também a Micro, que depois tenta 24 h no lugar do PC.
  try { await micro(); } catch (e) { log(`Micro: ${/capacity/i.test(e.message) ? 'sem vaga' : e.message}`); }
  if (!existsSync(join(DIR, 'nexo-maquina.txt'))) writeFileSync(join(DIR, 'nexo-maquina.txt'), 'Ainda sem vaga; tentando a cada 5 min\n');
}

async function micro() {
  const NOME = 'nexo-tentador';
  let inst = alive(await oci('GET', `${IAAS}/instances?${q({ compartmentId: C })}`)).find((i) => i.displayName === NOME);
  if (!inst) {
    const ad = (await oci('GET', `${IDENTITY}/availabilityDomains?${q({ compartmentId: C })}`))[0].name;
    const subnet = await network();
    const list = await oci('GET', `${IAAS}/images?${q({ compartmentId: C, operatingSystem: 'Canonical Ubuntu', operatingSystemVersion: '24.04', shape: 'VM.Standard.E2.1.Micro', sortBy: 'TIMECREATED', sortOrder: 'DESC' })}`);
    const img = list.find((i) => /Minimal/i.test(i.displayName)) ?? list[0];
    inst = await oci('POST', `${IAAS}/instances`, {
      availabilityDomain: ad, compartmentId: C, displayName: NOME, shape: 'VM.Standard.E2.1.Micro',
      sourceDetails: { sourceType: 'image', imageId: img.id },
      createVnicDetails: { subnetId: subnet.id, assignPublicIp: true },
      metadata: { ssh_authorized_keys: SSH },
    });
    log(`${NOME} criada; esperando ligar`);
  }
  for (let i = 0; i < 60 && inst.lifecycleState !== 'RUNNING'; i++) { await sleep(5000); inst = await oci('GET', `${IAAS}/instances/${inst.id}`); }
  const ip = await publicIp(inst.id);
  if (inst.lifecycleState === 'RUNNING' && !existsSync(join(DIR, 'nexo-tentador.txt'))) { writeFileSync(join(DIR, 'nexo-tentador.txt'), `nexo-tentador IP ${ip}\n`); log(`${NOME} no ar: IP ${ip}`); }
  console.log(`${NOME} ${inst.lifecycleState} IP ${ip}`);
}

const acao = process.argv[2];
(acao === 'ver' ? ver() : acao === 'tentar' ? tentar() : acao === 'micro' ? micro() : Promise.reject(new Error('use: ver | tentar | micro')))
  .catch((e) => { log(`erro: ${e.message}`); process.exitCode = 1; });
