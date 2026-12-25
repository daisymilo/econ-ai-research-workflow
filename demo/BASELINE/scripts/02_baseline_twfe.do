*==============================================================================
* 演示课题《企业数字化转型与全要素生产率（仿真演示）》
* 基准回归脚本：双向固定效应（公司FE + 年份FE），公司层面聚类标准误
* 适配基线版本：BASELINE_SPEC.md v1.0（面板 P01）
* 运行目录：项目根目录（demo/）
*==============================================================================
clear all
set more off

cap mkdir "BASELINE/logs"
cap mkdir "BASELINE/tables"
cap log close
log using "BASELINE/logs/02_baseline_twfe.log", replace text

* 1. 导入冻结基准面板（P01）
import delimited using "BASELINE/panels/panel_baseline.csv", varnames(1) stringcols(1 3) clear
encode stkcd, gen(stkcd_id)
xtset stkcd_id year

* 2. 描述性统计核验
local controls "Size Lev ROA Cashflow Age"
summarize TFP Dig `controls' SA_abs soe, detail

* 3. 基准双向固定效应回归（优先 reghdfe，若未安装则回退至 xtreg）
capture which reghdfe
if _rc == 0 {
    * 列(1)：仅核心解释变量 + 双向固定效应
    reghdfe TFP Dig, absorb(stkcd_id year) vce(cluster stkcd_id)
    estimates store m1

    * 列(2)：加入全部基准控制变量 + 双向固定效应
    reghdfe TFP Dig `controls', absorb(stkcd_id year) vce(cluster stkcd_id)
    estimates store m2
}
else {
    * 回退方案：xtreg 吸收公司固定效应并加入年份虚拟变量
    xtreg TFP Dig i.year, fe vce(cluster stkcd_id)
    estimates store m1

    xtreg TFP Dig `controls' i.year, fe vce(cluster stkcd_id)
    estimates store m2
}

* 4. 结果汇报与导出（若已安装 estout/esttab 则导出 CSV）
estimates table m1 m2, keep(Dig `controls') b(%9.4f) se(%9.4f) stats(N r2_a)
capture which esttab
if _rc == 0 {
    esttab m1 m2 using "BASELINE/tables/table1_baseline.csv", ///
        replace b(%9.4f) se(%9.4f) star(* 0.10 ** 0.05 *** 0.01) ///
        keep(Dig `controls') stats(N r2_within r2, labels("Observations" "Within R2" "Overall R2"))
}

log close
