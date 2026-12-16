// 珊瑚浅湾 · Three.js 体素鱼缸。固定斜俯视角，窗口四边即缸壁，单击投食。
// 独立外置 ES 模块，使用展示窗口自带的 THREE。原雪地：stage.js.bak。
const {sin, cos, PI, floor, round} = Math;
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
function randomSequence(seed) {
  return () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
}

// 鱼身剖面：每一格都沿 Z 轴挤出不同厚度，尾巴单独绕尾柄摆动。
const sprites = [
  [ // 橙白小丑鱼
    '.........kkkkkk',
    '........khooowwkk',
    '......kkhoookwwhhkk',
    'kk..kkwwkoookwwkoohk',
    'khkkohwwkrookwwkoooohk',
    'koookhwwkrookwwkoowwok',
    'krookowwkoookwwkoowkkok',
    'krokkrwwkrrrokwwkookkok',
    'kk..kkbbkrohrokbbkoork',
    '......kkrrrokrrbbrrkk',
    '........kkrrokkkkkk',
    '..........kkk',
  ],
  [ // 蓝吊
    '..........kkkkkk',
    '.......kkkcccccakk',
    '.....kkccaaaaaaackk',
    'yy..kcaakkkkkkaaaack',
    'kyykcakkkaaaakkkawwak',
    '.kyykkkkkaaaakkkawkkk',
    '..kyykkakkkkkkkaaaakk',
    '.kyykkaaaakyykaaaaabk',
    'kyyk.kdaaaakakaabbkk',
    'yk....kkdaaaaabbkk',
    '........kkkkkkkk',
  ],
  [ // 金色蝶鱼
    '......yy',
    '......kyyy',
    '.....kywhyyk',
    '....kywwkhyyk',
    '...kyywwkkhyk',
    'hh.kyywwkkhwhk',
    'kykyhywwkkhkwk',
    '.kyohhwwkkhkkhk',
    'kykoyywbbkhkkoyy',
    'oo.koyywwkhook',
    '....kooyyyookk',
    '.....koyook',
    '.....kook',
    '.....ok',
  ],
  ['....pppp','p..phhhhp','rpprpppwkp','.rprrrrkkp','p..krrrk','....kk'],
];
const pigment = {
  k: '#111f40', w: '#fffce9', b: '#9ae0e3', h: '#ffcb69', y: '#ffed65',
  o: '#ff8029', r: '#dc4150', p: '#ff8895', c: '#56faff', a: '#2786ff', d: '#454dc1',
};

const screenVertex = `
  varying vec2 tex;
  void main(){ tex=uv; gl_Position=vec4(position.xy,0.,1.); }
`;
// 由透视深度还原到镜头的距离。让焦平面向沙床倾斜，窄清晰带穿过鱼群。
const lens = `
  uniform sampler2D photo, depths;
  uniform vec2 pixel, clip;
  uniform float focus, scale;
  varying vec2 tex;
  float distanceAt(vec2 uv){
    float d=texture2D(depths,uv).r;
    return clip.x*clip.y/mix(clip.y,clip.x,d);
  }
  void main(){
    vec3 col=texture2D(photo,tex).rgb;
    float depth=distanceAt(tex);
    float band=tex.y-.465+.052*(tex.x-.5);
    float defocus=abs(depth-focus+band*4.6);
    float blur=max(smoothstep(.72,4.7,defocus),smoothstep(.105,.47,abs(band))*.91);
    // 顶部的小鱼仍保留轮廓，前景草叶可以虚得更明显。
    float radius=scale*blur*(1.-.26*smoothstep(.57,.84,tex.y));
    if(radius>.35){
      float sum=1.;
      for(int i=0;i<20;i++){
        float a=float(i)*2.39996;
        vec2 tap=tex+pixel*radius*sqrt((float(i)+1.)/20.)*vec2(cos(a),sin(a));
        float z=distanceAt(tap);
        float weight=1.-smoothstep(.35,1.65,depth-z);
        col+=texture2D(photo,tap).rgb*weight;
        sum+=weight;
      }
      col/=sum;
    }
    float fog=smoothstep(focus+.4,focus+5.5,depth);
    col=mix(col,vec3(.012,.19,.28),fog*.31*(1.-smoothstep(.64,.95,tex.y)));
    col*=1.-.22*smoothstep(.29,.7,length(tex-.5));
    gl_FragColor=vec4(col,1.);
    #include <colorspace_fragment>
  }
`;
// 水面从窗口上沿开始，不再绘制独立的玻璃盒和底座。
const waterFragment = `
  varying vec2 uvWater;
  uniform float t, aspect;
  void main(){
    float h=uvWater.y;
    float x=(uvWater.x-.5)*aspect+.5;
    vec3 c=mix(vec3(.004,.023,.115),vec3(.014,.63,.69),h*h);
    float u=x*9.-1.8*h;
    float ray=sin(u*3.1+t*.48)+sin(u*5.2-t*.33)+sin(u*7.1+t*.19);
    c+=vec3(.055,.175,.16)*pow(max(0.,ray*.38),2.)*h;
    vec2 q=floor(vec2(x,h)*vec2(128.,160.));
    float ripple=sin(q.x*.27+t)+cos(q.y*1.6-t*.7)+sin(q.x*.19-q.y*1.2+t*.61);
    c+=smoothstep(.91,1.,h)*smoothstep(.2,2.,ripple)*vec3(.44,.38,.28);
    gl_FragColor=vec4(c,1.);
  }
`;

export default function createScene(){
  const T=window.__qqStageLib.THREE;
  const world=new T.Scene();
  // 最大化时左栏可用区域约 245×570。以这块竖幅为主景，外侧布景留给较宽的窗口。
  const baseAspect=245/570, halfHeight=3.35, tilt=.50, yaw=.068, distance=9.6, back=distance+6.8;
  const core=halfHeight*baseAspect;
  const camera=new T.PerspectiveCamera(2*Math.atan(halfHeight/distance)*180/PI,1,.5,28);
  const origin=new T.Vector3(0,-.18,0);
  const backdrop=new T.Mesh(new T.PlaneGeometry(2,2),new T.ShaderMaterial({
    uniforms:{t:{value:0},aspect:{value:1}},fragmentShader:waterFragment,
    vertexShader:`varying vec2 uvWater;
      void main(){uvWater=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
  }));
  world.add(backdrop);
  camera.position.set(sin(yaw)*cos(tilt),sin(tilt),cos(yaw)*cos(tilt)).multiplyScalar(distance).add(origin);
  camera.lookAt(origin);
  camera.updateMatrixWorld();
  backdrop.quaternion.copy(camera.quaternion);
  backdrop.position.set(0,0,-back).applyMatrix4(camera.matrixWorld);
  const cube=new T.BoxGeometry(), matte=new T.MeshLambertMaterial();
  const clock={value:0}, rand=randomSequence(2847);
  const pick=a=>a[floor(rand()*a.length)];
  const block=(x,y,z,w,h,d,color)=>[x,y,z,w,h,d,color];
  const matrix=new T.Matrix4(), tint=new T.Color();
  // 一批方块一次提交，静态地形和每条鱼各自共用几何体。
  function batch(parent,blocks,material=matte){
    const mesh=new T.InstancedMesh(cube,material,blocks.length);
    blocks.forEach(([x,y,z,w,h,d,color],i)=>{
      mesh.setMatrixAt(i,matrix.makeScale(w,h,d).setPosition(x,y,z));
      mesh.setColorAt(i,tint.set(color));
    });
    mesh.castShadow=material===matte;
    parent.add(mesh);
    return mesh;
  }
  function tank(){
    world.add(new T.HemisphereLight(0xdcffff,0x829bdc,1.22));
    const sun=new T.DirectionalLight(0xfff1cf,2.52);
    sun.position.set(-3.2,10,3.8); world.add(sun);
    sun.castShadow=true;
    Object.assign(sun.shadow.camera,{left:-7,right:7,bottom:-6,top:6,near:.5,far:23});
    sun.shadow.camera.updateProjectionMatrix();
    sun.shadow.mapSize.set(512,512);
    sun.shadow.normalBias=.035; sun.shadow.bias=-.00035;
    // 两片浸在水中的侧玻璃。接缝向后收，前沿在可视区域以外。
    const glass=new T.ShaderMaterial({
      transparent:true,depthWrite:false,side:T.DoubleSide,
      vertexShader:`varying vec2 v;
        void main(){ v=uv; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.); }`,
      fragmentShader:`varying vec2 v;
        void main(){
          float seam=1.-smoothstep(0.,.018,v.x);
          float sheen=pow(max(0.,cos(15.*v.x+2.7*v.y)),14.);
          gl_FragColor=vec4(mix(vec3(.006,.085,.17),vec3(.41,.94,.96),.19*sheen+seam),.27+.23*seam);
        }`,
    });
    for(const sign of [-1,1]){
      const wall=new T.Mesh(new T.PlaneGeometry(7.7,6.65),glass);
      wall.rotation.y=-PI/2; wall.position.set(4.55*sign,.365,-.35);
      world.add(wall);
    }
    const rim=new T.DirectionalLight(0x56eaff,1.2);
    rim.position.set(3,3,-6); world.add(rim);
  }

  function garden(){
    const b=[];
    const put=(...args)=>b.push(block(...args));
    const mound=(x,z)=>Math.exp(-((Math.abs(x)-3.2)**2+(z+1)**2)*.55);
    const sand=(x,z)=>-2.67+.08*round(6*mound(x,z)+sin(x*2+z)+.6*cos(z*3));
    for(let i=0;i<61;i++) for(let j=0;j<39;j++){
      const x=(i-30)*.2,z=(j-20.5)*.2,h=sand(x,z)+3;
      const col=mound(x,z)>.42 ? pick(['#598e91','#417486','#64a9a2']) :
        pick(['#ffdda0','#f4c989','#ffedb9','#d9bf92','#ffe4aa']);
      put(x,-3+h/2,z,.2,h,.2,col);
      if(rand()<.09) put(x,sand(x,z)+.035,z,.115,.07,.095,pick(['#fbf2cb','#927561','#fca47b']));
    }
    function reef(x,z,r){
      const base=sand(x,z)-.25;
      for(let i=-r;i<=r;i++) for(let j=-r;j<=r;j++){
        const l=1-(i*i+j*j)/(r*r+.5);
        if(l<=0) continue;
        const h=.16*round(2+r*1.35*l+rand()*1.5);
        const px=x+i*.16,pz=z+j*.16;
        put(px,base+h/2,pz,.16,h,.16,pick(['#233552','#254461','#266377','#1b3d59']));
        if(rand()<.78) put(px,base+h+.035,pz,.16,.07,.16,pick(['#299890','#56b59a','#1a7680']));
      }
    }
    function antler(x,y,z,size,palette,level=2,lean=0,drift=0){
      const w=.08+.054*level;
      for(let i=0;i<size;i++){
        x+=lean*.079; z+=drift*.07; y+=.09;
        put(x,y,z,w,.11,w,palette[i===size-1?2:i>size*.56?1:0]);
        if(level && (i===floor(size*.29)||i===floor(size*.68))){
          antler(x,y,z,round(size*.61),palette,level-1,i<size*.5?-1:1,rand()*1.4-.7);
        }
      }
    }
    const rose=['#ba2555','#ff6165','#ffcc96'], mauve=['#7b42a3','#da6dce','#ffc2ff'];
    for(const s of [-1,1]){
      reef(s*3.08,-1.23,6); reef(s*3.44,.15,4); reef(s*2.15,-.55,4); reef(s*3.6,1.24,3);
      antler(s*2.72,-1.85,-.56,s<0?21:15,s<0?rose:mauve);
      antler(s*2.08,-2.48,.5,13,s<0?mauve:rose);
      antler(s*3.53,-2,.65,12,rose);
      for(let i=0;i<13;i++){
        const x=s*(2+rand()*2.13),z=-2.46+rand()*.63;
        const n=round(11+rand()*19);
        for(let j=0;j<n;j++){
          const u=j/n;
          put(x+.19*sin(i+u*6),sand(x,z)+j*.134,z+.13*cos(u*5+i),.14,.16,.095,
            u>.84?'#63dc97':u>.5?'#18ab89':'#11797b');
        }
      }
      for(let i=0;i<7;i++){
        const x=s*(2.61+rand()*.56),z=.68+rand()*.85, y=sand(x,z),h=.25+rand()*.55;
        put(x,y+h/2,z,.19,h,.19,'#ec7748');
        put(x,y+h,z,.23,.09,.23,'#ffc75e'); put(x,y+h+.05,z,.12,.02,.12,'#853253');
      }
    }
    for(let i=0;i<26;i++){
      const x=pick([-1,1])*(1.55+rand()*2.67),z=1.48+rand()*.95;
      for(let j=0;j<5;j++){
        const a=j*PI*.4;
        for(let k=0;k<4;k++) put(x+k*.051*cos(a),sand(x,z)+k*.097,z+k*.051*sin(a),.097,.11,.097,
          ['#0c6d6e','#0f997b','#49ca84','#abdf67'][k]);
      }
    }
    for(let i=0;i<5;i++) for(let j=0;j<5;j++){
      const x=.53+.093*j*cos(i*PI*.4),z=1.48+.093*j*sin(i*PI*.4);
      put(x,sand(x,z)+.07,z,.125,.11,.125,j%2?'#ff8b38':'#ff5036');
    }
    // 后坡的小礁石与贴近前玻璃的海草，让焦外也有可辨认的参照物。
    for(let i=-6;i<=6;i++) reef(i*.86,-3.65,2+floor(rand()*3));
    for(const side of [-1,1]){
      for(let i=0;i<19;i++){
        const x=side*(1.9+rand()*1.85), z=2.15+rand()*.84;
        const n=6+round(rand()*11);
        for(let j=0;j<n;j++){
          put(x+.18*sin(i+j*.3),sand(x,z)+j*.105,z+j*.015,.13,.115,.11,
            j<n*.68?'#08435a':j<n-1?'#09847e':'#55d697');
        }
      }
    }
    // 中央再布置一组独立的小礁石。方块三轴尺寸固定，不能靠压扁外侧珊瑚凑竖幅。
    for(const s of [-1,1]){
      reef(s*1.35,-1.43,3);
      reef(s*1.13,.37,2);
      antler(s*1.27,-2.14,-1.32,s<0?15:12,s<0?rose:mauve);
      antler(s*1.09,-2.39,.52,8,s<0?mauve:rose);
      for(let i=0;i<8;i++){
        const x=s*(.99+.54*rand()), z=1.84+.5*rand(), n=4+floor(7*rand());
        for(let j=0;j<n;j++) put(x+.10*sin(i+j*.42),sand(x,z)+j*.096,z,.082,.11,.08,
          j===n-1?'#70df9a':j<n*.6?'#085966':'#12957e');
      }
    }
    batch(world,b).receiveShadow=true;
  }

  const school=[], pellets=[];
  const gold=new T.MeshBasicMaterial({color:0xffae35});
  const delta=new T.Vector3(), path=new T.Vector3();
  function fish(kind,length,lane,speed,phase,z,range){
    const rows=sprites[kind], w=Math.max(...rows.map(s=>s.length)), h=rows.length;
    const body=[], fin=[], group=new T.Group();
    group.scale.setScalar(length/w);
    rows.forEach((s,j)=>[...s].forEach((ch,i)=>{
      if(!pigment[ch]) return;
      const x=i+.5-w/2, y=h/2-j-.5;
      const r=1-((x-w*.09)/(w*.41))**2-(y/(h*.47))**2;
      const depth=1+2*round(Math.sqrt(Math.max(0,r))*w*.113);
      if(i<4) fin.push(block(i-3.5,y,0,1,1,1,pigment[ch]));
      else body.push(block(x,y,0,1,1,depth,pigment[ch]));
    }));
    if(kind!==3) for(const side of [-1,1]){
      for(let j=0;j<3;j++) body.push(block(-j,-1-j*.45,side*(w*.124+j*.47),1.2,2,.97,['#ff9220','#ffdd50','#ffbd32'][kind]));
    }
    batch(group,body);
    const tail=batch(group,fin); tail.position.x=4-w/2;
    world.add(group);
    school.push({group,tail,lane,speed,phase,z,range});
  }
  function moveFish(t,dt){
    for(let i=pellets.length-1;i>=0;i--){
      const p=pellets[i]; p.position.y-=dt*.42;
      if(p.position.y< -1.7){world.remove(p);pellets.splice(i,1);}
    }
    school.forEach(({group,tail,lane,speed,phase,z,range},i)=>{
      const a=speed*t+phase;
      path.set(range*sin(a),lane+.22*sin(a*2.7+i),z+.78*cos(a));
      const p=i<4 && pellets.length && pellets[i%pellets.length];
      if(p) path.copy(p.position);
      const pos=group.position;
      if(t===0){
        pos.copy(path);
        group.rotation.y=Math.atan2(.78*sin(a),range*cos(a));
      }
      delta.subVectors(path,pos);
      const dist=delta.length();
      if(dist>.001){
        const dir=Math.atan2(-delta.z,delta.x)-group.rotation.y;
        group.rotation.y+=Math.atan2(sin(dir),cos(dir))*Math.min(1,dt*6);
        group.rotation.z=clamp(delta.y/dist,-.35,.35)*.8;
        pos.addScaledVector(delta,Math.min(1-Math.exp(-dt*6),dt*2.35/dist));
      }
      tail.rotation.y=.55*sin(t*8+i);
      if(p && dist<.45){world.remove(p);pellets.splice(pellets.indexOf(p),1);}
    });
  }
  const motes=Array.from({length:105},(_,i)=>({
    x:i<32?(i%2?1.12:-1.04):rand()*8.5-4.25,
    y:rand()*5.4,z:i<32?.6+rand()*.45:rand()*5-2.5,
    r:i<32?.04+rand()*.063:.018+rand()*.022,
  }));
  const dust=batch(world,motes.map(()=>block(0,0,0,1,1,1,'#daffff')),
    new T.MeshBasicMaterial({transparent:true,opacity:.61,depthWrite:false}));
  dust.frustumCulled=false;
  function drift(t){
    motes.forEach(({x,y,z,r},i)=>{
      const d=(y+t*(i<32?.63:.112))%5.4;
      dust.setMatrixAt(i,matrix.makeScale(r,r,r).setPosition(x+.13*sin(i+d*2),d-2.5,z));
    });
    dust.instanceMatrix.needsUpdate=true;
  }

  let renderer,canvas,frame=null,last=null;
  const buffer=new T.WebGLRenderTarget(1,1,{depthTexture:new T.DepthTexture(1,1)});
  const uniforms={photo:{value:buffer.texture},depths:{value:buffer.depthTexture},
    pixel:{value:new T.Vector2()},clip:{value:new T.Vector2(camera.near,camera.far)},
    focus:{value:distance-.58},scale:{value:1}};
  const screen=new T.Scene(), flat=new T.OrthographicCamera(-1,1,1,-1,0,2);
  const quad=new T.Mesh(new T.PlaneGeometry(2,2),new T.ShaderMaterial({
    vertexShader:screenVertex,fragmentShader:lens,uniforms,depthTest:false,depthWrite:false,
  }));
  quad.frustumCulled=false; screen.add(quad);
  function resize({width,height}){
    // 仅变更取景。宽窗增加左右视野并少量裁去上下，主景、鱼、游动路线一律不变。
    const aspect=width/height;
    const viewHeight=halfHeight*clamp((baseAspect/aspect)**.16,.83,1.08);
    camera.aspect=aspect;
    camera.fov=2*Math.atan(viewHeight/distance)*180/PI;
    camera.updateProjectionMatrix();
    // 水色背景按相同的像素密度铺满，避免光束跟着窗口被横向拉开。
    const plane=viewHeight*back/distance;
    backdrop.scale.set(plane*aspect,plane,1);
    backdrop.material.uniforms.aspect.value=aspect;
    const ratio=Math.min(1.45,680/Math.max(width,height));
    const w=round(width*ratio),h=round(height*ratio);
    if(buffer.width!==w || buffer.height!==h){
      buffer.setSize(w,h); renderer.setSize(w,h,false);
      uniforms.pixel.value.set(1/w,1/h);
    }
    uniforms.scale.value=Math.min(10,Math.min(w,h)*.021);
  }
  function draw(dt){
    clock.value+=dt; backdrop.material.uniforms.t.value=clock.value; moveFish(clock.value,dt); drift(clock.value);
    renderer.setRenderTarget(buffer); renderer.render(world,camera);
    renderer.setRenderTarget(null); renderer.render(screen,flat);
  }
  function tick(now){
    frame=requestAnimationFrame(tick);
    if(last!==null && now-last<32.8) return;
    draw(last===null?0:Math.min(.08,(now-last)/1000)); last=now;
  }
  function pause(){
    if(frame!==null) cancelAnimationFrame(frame);
    frame=last=null;
  }
  function resume(){ if(frame===null) frame=requestAnimationFrame(tick); }
  const ray=new T.Raycaster();
  function feed(e){
    const rect=canvas.getBoundingClientRect();
    ray.setFromCamera({x:2*(e.clientX-rect.left)/rect.width-1,y:1-2*(e.clientY-rect.top)/rect.height},camera);
    const {origin:eye,direction}=ray.ray;
    for(let i=0;i<5;i++){
      const p=new T.Mesh(cube,gold); p.scale.setScalar(.095);
      const z=1.35-i*.54;
      ray.ray.at((z-eye.z)/direction.z,p.position);
      p.position.x=clamp(p.position.x+rand()*.14-.07,-3.18,3.18);
      p.position.y=clamp(p.position.y,-.85,2.28);
      if(pellets.length>=15) world.remove(pellets.shift());
      pellets.push(p); world.add(p);
    }
  }
  return {
    mount(ctx){
      renderer=new T.WebGLRenderer({antialias:false,alpha:false});
      renderer.shadowMap.enabled=true;
      renderer.shadowMap.type=T.PCFShadowMap;
      canvas=renderer.domElement; canvas.className='stage-media';
      canvas.style.cssText='cursor:pointer;image-rendering:pixelated';
      canvas.setAttribute('aria-label','3D 像素鱼缸，单击投食');
      ctx.setVignette('rgba(1,8,24,.24)'); ctx.container.appendChild(canvas);
      canvas.addEventListener('click',feed);
      tank(); garden();
      fish(0,.98,.35,.42,-.39,.42,core*.56);
      fish(1,.87,-.60,.46,2.51,.83,core*.58);
      fish(2,.68,.94,.39,2.59,-.52,core*.71);
      for(let i=0;i<5;i++) fish(3,.39,1.39+.22*sin(i*2),.48,-1.2+i*.29,-1.57,core*.93);
      // 宽窗能看到外围鱼群，竖幅中它们偶尔游进画面。
      fish(2,.83,-.06,.31,-1.41,-.27,3.24);
      fish(3,.56,.67,.40,1.54,-1.05,3.54);
      resize(ctx); draw(0); resume();
    },
    update:resize,pause,resume,
    destroy(){
      pause();
      canvas.removeEventListener('click',feed);
      const resources=new Set([gold,buffer]);
      for(const scene of [world,screen]) scene.traverse(obj=>{
        if(obj.shadow) resources.add(obj.shadow);
        if(obj.isInstancedMesh) resources.add(obj);
        if(obj.isMesh){resources.add(obj.geometry);resources.add(obj.material);}
      });
      for(const resource of resources) resource.dispose();
      renderer.dispose(); canvas.remove();
    },
  };
}
