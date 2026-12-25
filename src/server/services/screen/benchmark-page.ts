// 비교 시험의 과제. 누르기, 입력, 고르기, 스크롤, 두 단계 생각이 필요한 일을 섞었다(#216).
export const BENCHMARK_TASKS = ["저장 누르기", "이름에 홍길동 입력하기", "배송 방법에서 퀵 고르기", "약관 동의 켜기", "아래로 내려 확인 누르기", "가장 싼 상품 담기"];

// 다른 파일을 부르지 않는 한 장짜리 화면. 시작을 누른 때부터 과제마다 걸린 시간과 잘못 누른 수를 센다.
export const BENCHMARK_PAGE = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>화면 조작 시험</title><style>
body{margin:0;background:#f4f5f7;color:#1b1f24;font:16px/1.6 system-ui,sans-serif}main{max-width:720px;margin:0 auto;padding:32px 20px}
h1{font-size:22px;margin:0 0 4px}#now{font-size:18px;font-weight:700;margin:20px 0 12px}section{padding:20px;border:1px solid #d5d9e0;border-radius:12px;background:#fff}
button,input,select{min-height:40px;padding:6px 14px;border:1px solid #b9c0cb;border-radius:8px;background:#fff;font:inherit}button{cursor:pointer}.row{display:flex;flex-wrap:wrap;gap:10px;margin:12px 0}
.tall{height:260px;overflow-y:auto;border:1px solid #d5d9e0;border-radius:8px;padding:0 14px}.items{display:grid;gap:8px}.item{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border:1px solid #e2e5ea;border-radius:8px}
</style></head><body><main><h1>화면 조작 시험</h1><p>시작을 누르면 시간을 잽니다. 과제 ${BENCHMARK_TASKS.length}개를 차례대로 하세요.</p><button id="start" type="button">시작</button><p id="now" role="status"></p><section id="area" hidden></section></main>
<script>
const area=document.getElementById("area"),now=document.getElementById("now"),start=document.getElementById("start");let index=-1,began=0,last=0,mistakes=0;const steps=[];
const wrong=()=>{mistakes+=1};const button=(name,run)=>{const item=document.createElement("button");item.type="button";item.textContent=name;item.onclick=run;return item};const row=(...items)=>{const box=document.createElement("div");box.className="row";box.append(...items);return box};
const shuffle=(items)=>{for(let at=items.length-1;at>0;at-=1){const other=Math.floor(Math.random()*(at+1));[items[at],items[other]]=[items[other],items[at]]}return items};
const labelled=(name,control)=>{const label=document.createElement("label");label.append(name+" ",control);return label};
const tasks=[
["'저장'을 누르세요.",()=>area.append(row(...shuffle([button("저장",next),button("취소",wrong),button("삭제",wrong),button("인쇄",wrong)])))],
["'이름'에 홍길동을 입력하고 '다음'을 누르세요.",()=>{const name=document.createElement("input"),memo=document.createElement("input");area.append(row(labelled("이름",name)),row(labelled("메모",memo)),row(button("다음",()=>name.value.trim()==="홍길동"&&!memo.value?next():wrong())))}],
["'배송 방법'에서 퀵을 고르고 '다음'을 누르세요.",()=>{const select=document.createElement("select");for(const name of["고르세요","택배","퀵","직접 받기"])select.add(new Option(name));area.append(row(labelled("배송 방법",select)),row(button("다음",()=>select.value==="퀵"?next():wrong())))}],
["'약관 동의'를 켜고 '다음'을 누르세요.",()=>{const agree=document.createElement("input"),news=document.createElement("input");agree.type=news.type="checkbox";area.append(row(labelled("약관 동의",agree)),row(labelled("광고 받기",news)),row(button("다음",()=>agree.checked&&!news.checked?next():wrong())))}],
["안내문을 맨 아래까지 내려 '확인'을 누르세요.",()=>{const box=document.createElement("div");box.className="tall";box.tabIndex=0;for(let at=1;at<=30;at+=1){const line=document.createElement("p");line.textContent="안내 "+at+"번째 줄입니다.";box.append(line)}box.append(row(button("확인",next)));area.append(box)}],
["가장 싼 상품을 담으세요.",()=>{const prices=shuffle([12900,8700,15400,9900]);const box=document.createElement("div");box.className="items";prices.forEach((price,at)=>{const item=document.createElement("div");item.className="item";const text=document.createElement("span");text.textContent="상품 "+"가나다라"[at]+" · "+price.toLocaleString("ko-KR")+"원";item.append(text,button("상품 "+"가나다라"[at]+" 담기",()=>price===8700?next():wrong()));box.append(item)});area.append(box)}]];
function show(){area.replaceChildren();area.hidden=false;now.textContent=(index+1)+"/"+tasks.length+" "+tasks[index][0];tasks[index][1]()}
function next(){const at=performance.now();steps.push(at-last);last=at;index+=1;if(index<tasks.length){show();return}
area.hidden=true;const total=at-began;now.textContent="끝났습니다. "+(total/1000).toFixed(1)+"초, 잘못 누른 수 "+mistakes;fetch(location.href,{method:"POST",body:JSON.stringify({totalMs:total,mistakes,steps})}).then((reply)=>{if(!reply.ok)throw 0}).catch(()=>{now.textContent+=" · 결과를 저장하지 못했습니다."});start.hidden=false;start.textContent="다시 시작"}
start.onclick=()=>{start.hidden=true;steps.length=0;mistakes=0;index=0;began=last=performance.now();show()};
</script></body></html>`;
