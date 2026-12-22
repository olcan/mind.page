import type { BrowserContext } from '@playwright/test'

// Offline gapi.iframes postMessage shim for Auth Emulator redirect and popup browser tests.
// Intercepts only https://apis.google.com/js/api.js* on the test context so both @firebase/auth
// and /emulator/auth/iframe communicate over real postMessage without network access.
const GAPI_SHIM_JS = `(function(){
  var CH='__mindpage_gapi_shim__',seq=0;
  function endpoint(getPeer){
    var hs=Object.create(null),q=[],out=Object.create(null);
    function deliver(m,src){
      var list=hs[m.e];
      if(!list||!list.length){q.push({m:m,s:src});return;}
      var res;for(var i=0;i<list.length;i++)res=list[i](m.p);
      src.postMessage({ch:CH,k:'reply',id:m.id,r:res},'*');
    }
    window.addEventListener('message',function(ev){
      var d=ev.data;if(!d||d.ch!==CH)return;
      var peer=getPeer();if(peer&&ev.source!==peer)return;
      if(d.k==='send')deliver(d,ev.source);
      else if(d.k==='reply'&&out[d.id]){var cb=out[d.id];delete out[d.id];cb([d.r]);}
    });
    return {
      register:function(e,fn){
        (hs[e]=hs[e]||[]).push(fn);
        q=q.filter(function(item){if(item.m.e===e){deliver(item.m,item.s);return false;}return true;});
      },
      send:function(e,p,cb){
        var id=++seq+':'+Math.random().toString(36).slice(2);
        if(typeof cb==='function')out[id]=cb;
        var peer=getPeer();if(peer)peer.postMessage({ch:CH,k:'send',e:e,p:p,id:id},'*');
      }
    };
  }
  var parentEp=null,ctx={
    open:function(opts,onOpen){
      var el=document.createElement('iframe'),attrs=opts.attributes||{};
      for(var k in attrs){
        if(k==='style'&&typeof attrs[k]==='object')Object.assign(el.style,attrs[k]);
        else el.setAttribute(k,attrs[k]);
      }
      var ready=false,waiters=[];
      window.addEventListener('message',function(ev){
        if(ev.source===el.contentWindow&&ev.data&&ev.data.ch===CH&&(ev.data.k==='ready'||ev.data.k==='pong')){
          ready=true;waiters.splice(0).forEach(function(fn){fn();});
        }
      });
      el.src=opts.url;(opts.where||document.body).appendChild(el);
      var ep=endpoint(function(){return el.contentWindow;});
      var h={
        restyle:function(){return Promise.resolve();},
        ping:function(cb){
          return new Promise(function(res){
            var done=function(){if(typeof cb==='function')cb();res();};
            if(ready)return done();
            waiters.push(done);
            try{if(el.contentWindow)el.contentWindow.postMessage({ch:CH,k:'ping'},'*');}catch(_){}
          });
        },
        register:ep.register,send:ep.send
      };
      return typeof onOpen==='function'?onOpen(h):h;
    },
    getParentIframe:function(){
      if(!parentEp){
        parentEp=endpoint(function(){return window.parent;});
        window.addEventListener('message',function(ev){
          if(ev.source===window.parent&&ev.data&&ev.data.ch===CH&&ev.data.k==='ping'){
            window.parent.postMessage({ch:CH,k:'pong'},'*');
          }
        });
        window.parent.postMessage({ch:CH,k:'ready'},'*');
      }
      return parentEp;
    }
  };
  window.gapi={
    load:function(_m,o){var cb=typeof o==='function'?o:o&&o.callback;Promise.resolve().then(function(){if(typeof cb==='function')cb();});},
    iframes:{Iframe:function(){},CROSS_ORIGIN_IFRAMES_FILTER:{},getContext:function(){return ctx;}}
  };
  var src=document.currentScript&&document.currentScript.src;
  if(src){try{var fn=new URL(src,location.href).searchParams.get('onload');if(fn&&typeof window[fn]==='function')Promise.resolve().then(function(){window[fn]();});}catch(_){}}
  if(typeof window.gapi_onload==='function')Promise.resolve().then(function(){window.gapi_onload();});
})();`

export async function installGapiShim(context: BrowserContext): Promise<void> {
  await context.route('https://apis.google.com/js/api.js*', async route => {
    await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: GAPI_SHIM_JS })
  })
}
