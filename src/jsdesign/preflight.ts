import { issue, walk, type BridgeNode, type Issue } from '../shared/model';

// The same design rule applies to a PS selection and an older clipboard package.
export function jsDesignImportIssues(nodes:BridgeNode[],autoFallback=false):Issue[]{
  const issues:Issue[]=[];
  walk(nodes,node=>{
    if(node.text?.runs.some(run=>run.style.underline&&run.style.strike)){
      issues.push(issue(node,'TEXT_DECORATION',autoFallback
        ?'即时设计的文字装饰只能设置一种，已优先保留下划线。'
        :'即时设计的文字装饰只能设置一种，无法同时保留下划线和删除线。',
        autoFallback?'warning':'error'));
    }
  });
  return issues;
}
