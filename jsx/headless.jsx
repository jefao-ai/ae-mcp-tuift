// Agente residente sem interface (AfterFX -m -noui -r headless.jsx).
// No -noui o app.scheduleTask não roda e o AE fecha quando o script termina,
// então este script carrega o agente (se o stub de Startup não carregou),
// cancela a tarefa agendada e atende a caixa de mensagens num laço com
// $.sleep até aparecer o arquivo STOP no diretório da instância (ou o tempo
// limite AE_MCP_HEADLESS_MAX_S, padrão 4 h). Ao sair, fecha o AE sem salvar.
function hlog(m){try{var f=new File(Folder.temp.fsName+'/mcp-aftereffects/headless.log');f.encoding='UTF-8';if(f.open('a')){f.writeln('['+new Date().toString()+'] '+m);f.close();}}catch(e){}}
hlog('inicio '+$.fileName);
try {
(function headlessEntry() {
    var root = 'C:/Users/PC/AppData/Local/Temp/mcp-aftereffects';
    try { var r = $.getenv("AE_MCP_RUNTIME_ROOT"); if (r) root = String(r).replace(/\\/g, "/"); } catch (e0) { }
    if (!$.global.AE_MCP_RUNTIME_ROOT_OVERRIDE) $.global.AE_MCP_RUNTIME_ROOT_OVERRIDE = root;
    if (!$.global.AE_MCP_AGENT_MAILBOX) $.global.AE_MCP_AGENT_MAILBOX = root + "/runtime";
    if (!$.global.AE_MCP_AGENT) $.evalFile(new File(new File($.fileName).parent.fsName + "/agent.jsx"));
    var agent = $.global.AE_MCP_AGENT;
    if (!agent) return;
    hlog('agente ok, id ' + agent.state.id);
    agent.stop();
    // STOP velho (de um AE que caiu antes de ler) não pode fechar este AE novo
    try { if (agent.state.dir) { var velho = new File(agent.state.dir + "/STOP"); if (velho.exists) velho.remove(); } } catch (eStop) { }
    var maxS = 4 * 3600;
    try { var m = parseInt($.getenv("AE_MCP_HEADLESS_MAX_S"), 10); if (m > 0) maxS = m; } catch (e1) { }
    var t0 = new Date().getTime();
    while (true) {
        agent.tick();
        var dir = agent.state.dir;
        if (dir && new File(dir + "/STOP").exists) { new File(dir + "/STOP").remove(); break; }
        if ((new Date().getTime() - t0) / 1000 > maxS) break;
        $.sleep(250);
    }
    try { if (agent.state.dir) new File(agent.state.dir + "/heartbeat.json").remove(); } catch (e2) { }
    try { app.project.close(CloseOptions.DO_NOT_SAVE_CHANGES); } catch (e3) { }
})();
} catch (eTop) { hlog('erro: ' + (eTop && eTop.message ? String(eTop.message) : 'desconhecido') + ' linha ' + (eTop && eTop.line ? String(eTop.line) : '?')); }
hlog('fim');
