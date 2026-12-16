import json, ast, os, csv, io, hashlib, string, datetime, shutil, re
B='/tmp/sasha_phase2_prep'
OUT='/tmp/sasha_phase2_prep/out'
ALPH=string.ascii_letters+string.digits+'_-'

def P(x):
    if isinstance(x,str):
        try: return ast.literal_eval(x)
        except Exception: return x
    return x

def stable_id(seed, prefix=''):
    h=hashlib.sha256(seed.encode('utf-8')).digest()
    # 10 chars base alphabet from digest + counter if needed
    n=int.from_bytes(h[:8],'big')
    s=''
    for _ in range(10):
        s+=ALPH[n%len(ALPH)]; n//=len(ALPH)
    return (prefix+s)[:10] if not prefix else prefix + s[:max(0,10-len(prefix))]

TAGMAP={
 'default':'gray','gray':'gray','brown':'orange','orange':'orange','yellow':'yellow',
 'green':'green','blue':'blue','purple':'purple','pink':'pink','red':'red','teal':'teal','white':'white'
}
def affine_color(nc):
    tok=TAGMAP.get((nc or 'default').lower(),'gray')
    return 'var(--affine-tag-%s)'%tok

MAP={'title':'title','text':'rich-text','select':'select','multi_select':'multi-select',
     'number':'number','date':'date','url':'link','status':'select',
     'person':'rich-text','file':'rich-text','created_time':'created-time',
     'created_by':'created-by','rollup':'rich-text'}
JSONEQ_TYPES={'status','person','file','rollup'}
NATIVE_MODES={'table':'table','board':'kanban','calendar':'calendar'}

s=json.load(open(B+'/sasha_schema_now.json'))
z=json.load(open(B+'/zip_order.json'))
blk={k.replace('-',''):v for k,v in s['blocks'].items()}
col={k.replace('-',''):v for k,v in s['collections'].items()}
vw={k.replace('-',''):v for k,v in s['views'].items()}
aff=json.load(open(B+'/sasha_affine_state.json'))
state={d['index']:d for d in aff['dbs']}
live=json.load(open(B+'/live_dbs_dump.json'))
n2a=json.load(open(B+'/live_1855/sasha_notion_to_affine.json'))
rpm=json.load(open(B+'/row_page_map.json'))
mf=json.load(open(B+'/live_1855/sasha_missing_full.json'))
# live rows plain
def plain(v):
    if isinstance(v,dict):
        t=v.get('__type')
        if t=='YArray': return [plain(x) for x in v.get('items',[])]
        if t=='YMap': return {k:plain(x) for k,x in v.items() if k!='__type'}
        if t=='YText': return v.get('text','')
        return {k:plain(x) for k,x in v.items()}
    if isinstance(v,list): return [plain(x) for x in v]
    return v

MONTHS={m:i+1 for i,m in enumerate(['January','February','March','April','May','June','July','August','September','October','November','December'])}
def parse_date_ms(sv):
    if not sv: return None
    sv=sv.strip()
    m=re.match(r'^([A-Za-z]+)s+(d{1,2}),s*(d{4})$',sv)
    if m and m.group(1) in MONTHS:
        return int(datetime.datetime(int(m.group(3)),MONTHS[m.group(1)],int(m.group(2)),tzinfo=datetime.timezone.utc).timestamp()*1000)
    try:
        d=datetime.datetime.fromisoformat(sv.replace('Z','+00:00'))
        if d.tzinfo is None: d=d.replace(tzinfo=datetime.timezone.utc)
        return int(d.timestamp()*1000)
    except Exception:
        return None

def norm_options(rawp, dbidx, key):
    out=[]
    opts=rawp.get('options') or []
    if isinstance(opts,dict): opts=list(opts.values())
    for i,o in enumerate(opts):
        if not isinstance(o,dict): continue
        orig_id=o.get('id')
        val=o.get('value', o.get('name', ''))
        if o.get('name') is not None and o.get('value') is None: val=o.get('name')
        aid=stable_id(f'{dbidx}|{key}|opt|{orig_id or val}|{i}')
        out.append({
          'id': aid, 'notion_id': orig_id, 'value': val, 'name': val,
          'notion_color': o.get('color','default'),
          'color': affine_color(o.get('color','default')),
          'original': o
        })
    return out

def map_affine_type(nt): return MAP.get(nt, 'rich-text')

def build_columns(dbi, schema, coll_format):
    cols=[]; key_to_id={}; title_key=None
    for key, rawp in schema.items():
        if not isinstance(rawp,dict): continue
        nt=rawp.get('type'); at=map_affine_type(nt)
        if nt=='title': title_key=key
        cid=stable_id(f'{dbi}|col|{key}')
        opts=norm_options(rawp, dbi, key) if nt in ('select','multi_select','status') else []
        data={}
        if at=='select':
            data={'options':[{'id':o['id'],'value':o['value'],'color':o['color']} for o in opts]}
        elif at=='multi-select':
            data={'options':[{'id':o['id'],'value':o['value'],'color':o['color']} for o in opts]}
        elif at=='number':
            fmt=rawp.get('number_format') or 'number'
            fmtmap={'number':'number','number_with_commas':'number','percent':'percent','dollar':'dollar','euro':'euro','pound':'pound','yen':'yen','ruble':'ruble','rupee':'rupee','won':'won','yuan':'yuan'}
            nprec=rawp.get('number_precision') or 0
            try: nprec=int(nprec)
            except Exception:
                mm=re.search(r'(\d+)',str(nprec)); nprec=int(mm.group(1)) if mm else 0
            data={'decimal': nprec, 'format': fmtmap.get(fmt,'number'), 'notionNumberFormat': fmt}
        elif at in ('created-time','created-by'):
            data={}
        width=320 if at=='title' else 220
        colitem={
          'key': key, 'id': cid, 'name': rawp.get('name', key), 'notion_type': nt,
          'affine_type': at, 'native_type': nt in ('title','text','select','multi_select','number','date','url','created_time','created_by'),
          'json_equivalent': nt in JSONEQ_TYPES or bool({k:v for k,v in rawp.items() if k not in ('name','type','options')}),
          'width': width, 'data': data, 'options': opts,
          'notion_schema': rawp,
          'status_groups': rawp.get('groups') if nt=='status' else None,
          'default_option': rawp.get('defaultOption') if nt=='status' else None,
        }
        cols.append(colitem); key_to_id[key]=cid
    if title_key is None:
        # fallback construct title? schema should have one
        title_key='__title__'; cid=stable_id(f'{dbi}|col|{title_key}')
        cols.insert(0,{'key':title_key,'id':cid,'name':'Title','notion_type':'title','affine_type':'title','native_type':True,'json_equivalent':False,'width':320,'data':{},'options':[],'notion_schema':{'name':'Title','type':'title'}})
        key_to_id[title_key]=cid
    return cols, key_to_id, title_key

def prop_col_id(prop, key_to_id, title_key, cols):
    if prop in ('title','title_column',None): return key_to_id.get(title_key)
    if prop in key_to_id: return key_to_id[prop]
    # property might be a name
    for c in cols:
        if c['name']==prop: return c['id']
    return None

def view_columns_list(v, cols, key_to_id, title_key, kind):
    f=v.get('format') or {}
    src_key={'board':'board_properties','calendar':'calendar_properties','gallery':'gallery_properties','timeline':'timeline_properties','list':'table_properties','table':'table_properties'}[kind]
    plist=f.get(src_key)
    if plist is None:
        plist=[]
    if isinstance(plist,dict): plist=list(plist.values())
    vis={}; order=[]; width={}
    for ent in plist:
        if not isinstance(ent,dict): continue
        cid=prop_col_id(ent.get('property'), key_to_id, title_key, cols)
        if not cid: continue
        if cid not in vis:
            order.append(cid); vis[cid]=bool(ent.get('visible', True))
        if ent.get('width'): width[cid]=int(ent['width'])
    # table_properties may also provide widths for other view types
    tp=f.get('table_properties') or []
    if isinstance(tp,dict): tp=list(tp.values())
    for ent in tp:
        if isinstance(ent,dict):
            cid=prop_col_id(ent.get('property'), key_to_id, title_key, cols)
            if cid and ent.get('width'): width[cid]=int(ent['width'])
    colby={c['id']:c for c in cols}
    out=[]
    for cid in order:
        c=colby.get(cid)
        if not c: continue
        out.append({'id':cid,'width':width.get(cid,c['width']),'hide':not vis.get(cid,True)})
    for c in cols:
        if c['id'] not in [x['id'] for x in out]:
            out.append({'id':c['id'],'width':width.get(c['id'],c['width']),'hide':True})
    return out

def map_sort(q, key_to_id, title_key, cols):
    out=[]
    if not isinstance(q,dict): return out
    for s in q.get('sort') or []:
        if not isinstance(s,dict): continue
        prop=s.get('property')
        cid=prop_col_id(prop, key_to_id, title_key, cols)
        if not cid and s.get('type')=='title': cid=key_to_id.get(title_key)
        if cid:
            out.append({'columnId':cid,'desc': (s.get('direction')=='descending')})
    return out

def map_filters(v):
    f=v.get('format') or {}
    q=v.get('query2') or {}
    raw=[]
    if f.get('property_filters'): raw.extend(f['property_filters'])
    if isinstance(q,dict) and q.get('filter'): raw.append(q['filter'])
    return raw

def build_view(v, vid, dbi, cols, key_to_id, title_key, title_col_id, idx):
    nt=v.get('type'); name=v.get('name') or {'table':'Table view','board':'Board view','calendar':'Calendar view','gallery':'Gallery view','timeline':'Timeline view','list':'List view'}.get(nt,'View')
    native = nt in NATIVE_MODES
    mode = NATIVE_MODES.get(nt,'table')
    vcols=view_columns_list(v,cols,key_to_id,title_key,nt)
    f=v.get('format') or {}; q=v.get('query2') or {}
    affv={'id':vid,'name':name,'mode':mode,'columns':vcols,
          'filter':{'type':'group','op':'and','conditions':[]},
          'groupBy':None,'sort':None,
          'header':{'titleColumn':title_col_id,'iconColumn':'type'}}
    if nt=='board':
        bcby=f.get('board_columns_by') or f.get('collection_group_by') or {}
        gprop=bcby.get('property') if isinstance(bcby,dict) else None
        gcid=prop_col_id(gprop,key_to_id,title_key,cols) if gprop else None
        if gcid:
            gcol=next((c for c in cols if c['id']==gcid),None)
            gname=gcol['affine_type'] if gcol else 'select'
            if gname in ('rich-text','link','number','date'): gname='select'
            affv['groupBy']={'columnId':gcid,'name':gname,'type':'groupBy'}
        affv['groupProperties']=[]
        # map board_columns order to groupBy option ordering sidecar
    elif nt=='calendar':
        cb=q.get('calendar_by') if isinstance(q,dict) else None
        cid=prop_col_id(cb,key_to_id,title_key,cols) if cb else None
        vis=[c['id'] for c in vcols if not c.get('hide')]
        affv['date']={'startColumnId':cid,'endColumnId':None}
        affv['card']={'titleColumnId':title_col_id,'visiblePropertyIds':[x for x in vis if x!=title_col_id]}
        affv['sources']={'workspaceCalendar':{'enabled':True}}
        affv['ui']={}
    sorts=map_sort(q,key_to_id,title_key,cols)
    if sorts: affv['sort']=sorts
    # sidecar JSON-equivalent preserved original Notion config
    affv['notionOriginal']=json.dumps({'type':nt,'name':v.get('name'),'format':f,'query2':q},ensure_ascii=False,separators=(',',':'))
    affv['notionType']=nt
    affv['jsonEquivalent']= not native
    if not native:
        affv['fallbackFrom']=nt
        affv['nativeMode']=None
    else:
        affv['nativeMode']=mode
    filters=map_filters(v)
    return {
      'id':vid,'notion_view_id':v.get('id'),'name':name,'notion_name':v.get('name'),
      'notion_type':nt,'affine_mode':mode,'native':native,'fallback':not native,
      'affine_view':affv,
      'json_equivalent': None if native else {'reason':f'No native AFFiNE 0.27.4 view mode for Notion {nt}','preserved_in':'affine_view.notionOriginal'},
      'notion_view': {'id':v.get('id'),'type':nt,'name':v.get('name'),'format':f,'query2':q},
      'filter_preserved':filters,
      'sort_preserved':q.get('sort') if isinstance(q,dict) else None,
      'calendar_by_preserved': q.get('calendar_by') if isinstance(q,dict) else None,
    }

databases=[]; total_rows=0; total_cols=0; total_views=0; total_native=0; total_fallback=0
live_by_idx={d['index']:d for d in live['docs']}
for i,(raw_nid, zpath) in enumerate(z):
    nid=raw_nid.replace('-','')
    b=blk[nid]
    cid=(b.get('collection_id') or '').replace('-','')
    c=col.get(cid) or {}
    schema=P(c.get('schema')) or {}
    if isinstance(schema,str):
        # failed parse fallback
        schema={}
    st=state.get(i,{})
    is_ml = (i==40)
    cols,key_to_id,title_key=build_columns(i,schema,c.get('format'))
    title_col=next((x for x in cols if x['key']==title_key),cols[0])
    title_col_id=title_col['id']
    raw_vids=[x.replace('-','') for x in b.get('view_ids',[])]
    views=[]
    for vi,vidraw in enumerate(raw_vids):
        v=vw.get(vidraw)
        if not v: continue
        vid=stable_id(f'{i}|view|{vidraw}','v')
        views.append(build_view(v,vid,i,cols,key_to_id,title_key,title_col_id,vi))
    # also views maybe collection view_ids? use block only; count 57 matches
    total_cols+=len(cols); total_views+=len(views)
    total_native+=sum(1 for v in views if v['native']); total_fallback+=sum(1 for v in views if v['fallback'])
    # CSV copy
    src_csv=os.path.join(B,'csv_old',os.path.basename(zpath[1]))
    dst_csv=os.path.join(OUT,'data','csv',f'db_{i:02d}.csv')
    if os.path.exists(src_csv): shutil.copyfile(src_csv,dst_csv)
    else:
        # find by notion id
        cand=[p for p in os.listdir(os.path.join(B,'csv_old')) if raw_nid.split('-')[0] in p]
        if cand: shutil.copyfile(os.path.join(B,'csv_old',cand[0]),dst_csv)
    # title host
    host_title=st.get('host') or ('Контент план' if is_ml else os.path.basename(os.path.dirname(zpath[1])) or os.path.basename(zpath[1]))
    if is_ml: host_title='Контент план'
    rows=[]
    if not is_ml:
        a=rpm[raw_nid]['assignment'] if raw_nid in rpm else {}
        lrows=live_by_idx.get(i,{}).get('rows',[])
        live_row_ids=[r['id'] for r in lrows]
        for k in sorted(a.keys(), key=lambda x:int(x)):
            idx=int(k); pid=a[k]; did=n2a.get(pid)
            liveid=live_row_ids[idx] if idx < len(live_row_ids) else None
            lr=lrows[idx] if idx<len(lrows) else {}
            title=None
            if isinstance(lr.get('text'),dict): title=lr['text'].get('text')
            rows.append({'i':idx,'notion_page_id':pid,'docId':did,'liveRowId':liveid,'title':title})
        src='existing_live'
    else:
        rawcsv=open(dst_csv,encoding='utf-8-sig').read() if os.path.exists(dst_csv) else ''
        cr=list(csv.DictReader(io.StringIO(rawcsv)))
        docs=[x for x in mf if x.get('folderId')=='no966bz1M5q6KoWBRmWbq']
        unused=list(docs)
        for idx,crrow in enumerate(cr):
            title=crrow.get('Name','')
            # match exact first then stripped
            cand=None
            for x in unused:
                if x['title']==title: cand=x; break
            if cand is None:
                for x in unused:
                    if x['title'].strip()==title.strip(): cand=x; break
            amb=False
            if cand is None:
                rows.append({'i':idx,'title':title,'notion_page_id':None,'docId':None,'values':crrow,'match':'unmatched'})
                continue
            dup=sum(1 for x in unused if x['title'].strip()==cand['title'].strip())>1
            amb=dup
            unused.remove(cand)
            did=n2a.get(cand['notion_id'])
            vals={}
            for c_ in cols:
                nm=c_['name']
                rawv=crrow.get(nm,'')
                if c_['notion_type']=='title': vals[c_['key']]=rawv
                elif c_['affine_type']=='multi-select':
                    vals[c_['key']]=[z.strip() for z in rawv.split(',') if z.strip()]
                elif c_['affine_type']=='select':
                    vals[c_['key']]=rawv.strip() if rawv else ''
                elif c_['affine_type']=='date':
                    vals[c_['key']]=parse_date_ms(rawv)
                elif c_['affine_type']=='number':
                    try: vals[c_['key']]=float(rawv.replace(',','.')) if rawv.strip() else None
                    except Exception: vals[c_['key']]=rawv
                else: vals[c_['key']]=rawv
            rows.append({'i':idx,'title':title,'notion_page_id':cand['notion_id'],'docId':did,'liveRowId':None,'values':vals,'match':'title','ambiguous':amb})
        src='csv_new_db'
    total_rows+=len(rows)
    db={
      'index':i,'title':host_title,'host_title':host_title,'notion_name_hint':os.path.basename(zpath[1]),
      'notion_block_id':raw_nid,'notion_collection_id':b.get('collection_id'),
      'notion_view_ids':b.get('view_ids',[]),
      'notion_block_parent_id':b.get('parent_id'),'notion_block_type':b.get('type'),
      'source_csv':f'data/csv/db_{i:02d}.csv',
      'host_doc_id': st.get('docId'),
      'db_block_id': st.get('block'),
      'host_title_existing': st.get('data',{}).get('title') if st else None,
      'action': 'rebuild_in_place' if not is_ml else 'create_or_adopt_host_doc',
      'columns': cols,
      'column_count': len(cols),
      'title_column_id': title_col_id,
      'title_column_key': title_key,
      'views': views,
      'view_count': len(views),
      'rows_source': src,
      'row_count': len(rows),
      'rows': rows,
    }
    if is_ml:
        db['target']={
          'host_title':'Контент план',
          'host_doc_id': None,
          'db_block_id': None,
          'host_folder_id':'fgJCz5gzPAG7C-h6ojuLo',
          'row_folder_id':'no966bz1M5q6KoWBRmWbq',
          'notion_host_page_id':'320a018360d68058bb47edf2126e2d09',
          'collision_candidates':['HHGIJjYOBc'],
          'note':'Create host doc in host_folder_id or adopt only if fresh folder link exists for exact title Контент план in fgJCz5gzPAG7C-h6ojuLo; do not adopt unrelated phase1 candidate HHGIJjYOBc.'
        }
    databases.append(db)

summary={
  'databases':len(databases),
  'columns':total_cols,
  'notion_columns_by_type':{},
  'affine_columns_by_type':{},
  'rows_existing':sum(d['row_count'] for d in databases if d['index']!=40),
  'rows_new_db41':next(d['row_count'] for d in databases if d['index']==40),
  'rows_total':total_rows,
  'views_notion_total':total_views,
  'views_native':total_native,
  'views_fallback':total_fallback,
  'views_notion_by_type':{},
  'views_affine_mode_by_type':{},
  'native_column_types':['title','rich-text','select','multi-select','number','date','link','created-time','created-by'],
  'json_equivalent_column_types':['status->select + preserved status groups/defaultOption JSON','person->rich-text + preserved schema JSON','file->rich-text + preserved schema JSON','rollup->rich-text + preserved schema JSON'],
}
for d in databases:
    for c in d['columns']:
        summary['notion_columns_by_type'][c['notion_type']]=summary['notion_columns_by_type'].get(c['notion_type'],0)+1
        summary['affine_columns_by_type'][c['affine_type']]=summary['affine_columns_by_type'].get(c['affine_type'],0)+1
    for v in d['views']:
        summary['views_notion_by_type'][v['notion_type']]=summary['views_notion_by_type'].get(v['notion_type'],0)+1
        summary['views_affine_mode_by_type'][v['affine_mode']]=summary['views_affine_mode_by_type'].get(v['affine_mode'],0)+1

manifest={
 'schema_version':'1.0',
 'generated_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),
 'phase':'READ_ONLY_PREP',
 'workspace_id': os.environ.get('AFFINE_WORKSPACE',''),
 'mode':'exact_rebuild_plan_no_mcp',
 'notion_source':{'schema':'sasha_schema_now.json','rows_existing':'live_dbs_dump + row_page_map + sasha_notion_to_affine','rows_new':'data/csv/db_40.csv + sasha_missing_full row docs'},
 'color_mapping':TAGMAP,
 'type_mapping':MAP,
 'summary':summary,
 'targets':{
   'db41':{'index':40,'title':'Контент план','notion_host_page_id':'320a018360d68058bb47edf2126e2d09','host_folder_id':'fgJCz5gzPAG7C-h6ojuLo','row_folder_id':'no966bz1M5q6KoWBRmWbq','rows':23,'views':1,'columns':5,'host_doc_id':None,'collision_candidate':'HHGIJjYOBc'}
 },
 'databases':databases,
}
with open(os.path.join(OUT,'manifest.json'),'w',encoding='utf-8') as f:
    json.dump(manifest,f,ensure_ascii=False,separators=(',',':'))
print(json.dumps(summary,ensure_ascii=False,indent=1))
print('size',os.path.getsize(os.path.join(OUT,'manifest.json')))
# quick db41 row match check
d40=databases[40]
print('db41 matched',sum(1 for r in d40['rows'] if r.get('docId')),'unmatched',[r['title'] for r in d40['rows'] if not r.get('docId')])
print('db41 amb',[(r['i'],r['title'],r['docId']) for r in d40['rows'] if r.get('ambiguous')])
# check host info for 0-39
print('hosts missing',[(d['index'],d['title']) for d in databases[:40] if not d['host_doc_id'] or not d['db_block_id']])
