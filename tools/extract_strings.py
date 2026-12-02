#!/usr/bin/env python3
"""index.html ve server.js içindeki metin sabitlerini (yorum/regex hariç) çıkarır: /tmp/strings.json"""
import re, json, sys
def lex(src):
    i=0;n=len(src);out=[];prev=''
    while i<n:
        c=src[i]
        if src.startswith('//',i):
            j=src.find('\n',i); i=n if j<0 else j; continue
        if src.startswith('/*',i):
            j=src.find('*/',i+2); i=n if j<0 else j+2; continue
        if c in '\'"':
            j=i+1;buf=[]
            while j<n and src[j]!=c and src[j]!='\n':
                if src[j]=='\\' and j+1<n:
                    e=src[j+1]; buf.append({'n':'\n','t':'\t'}.get(e,e)); j+=2
                else: buf.append(src[j]); j+=1
            out.append(''.join(buf)); i=j+1; prev='s'; continue
        if c=='`':
            j=i+1
            while j<n and src[j]!='`':
                j+= 2 if src[j]=='\\' else 1
            i=j+1; prev='s'; continue
        if c=='/' and prev in ('(',',','=',':','[','!','&','|','?','{','}',';','r',''):
            j=i+1;cls=False
            while j<n and src[j]!='\n':
                if src[j]=='\\': j+=2; continue
                if src[j]=='[': cls=True
                elif src[j]==']': cls=False
                elif src[j]=='/' and not cls: break
                j+=1
            i=j+1; prev='s'; continue
        if not c.isspace():
            prev=c if not (c.isalnum() or c in '_$') else 'w'
            if c.isalnum() and src[i:i+6]=='return': prev='r'
        i+=1
    return out
def script_of(p):
    s=open(p,encoding='utf-8').read()
    if p.endswith('.html'):
        a=s.index('<script>\n(function'); b=s.rindex('</script>'); return s[a+8:b]
    return s
res={'client':lex(script_of('public/index.html')),'server':lex(script_of('server.js'))}
html=open('public/index.html',encoding='utf-8').read()
body=html[html.index('<body>'):html.index('<script src')]
st=set()
for m in re.finditer(r'>([^<>{}\n][^<>{}]*)<',body):
    t=m.group(1).strip()
    if t: st.add(t)
for m in re.finditer(r'(?:title|placeholder|aria-label)="([^"]{2,200})"',body): st.add(m.group(1))
res['html']=sorted(st)
json.dump(res,open('/tmp/strings.json','w'),ensure_ascii=False)
print({k:len(v) for k,v in res.items()})
