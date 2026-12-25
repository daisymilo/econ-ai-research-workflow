# 修改日志

倒序记录，每次修改在顶部追加条目。

---

### 2026-12-24｜决策｜冻结基准口径v1.0并立项T002异质性与机制检验
- 改了什么：将T001验证通过的仿真样本口径、变量定义、基准双向固定效应模型与公司-年度主面板（P01）正式写入`BASELINE/BASELINE_SPEC.md`（v1.0）；在`TIMELINE/TIMELINE.md`中标记T001完成，新建`T002_产权异质性与融资约束机制`主题目录与空白局部稿。
- 关键进展：基准回归结果稳健显著（全要素生产率对数字化转型系数0.0634，p<0.01），研究底座已冻结，准备开展T002异质性与融资约束机制检验。
- 涉及文件：BASELINE/BASELINE_SPEC.md、TIMELINE/TIMELINE.md、TIMELINE/T002_产权异质性与融资约束机制/T002_局部稿.md、CHANGELOG.md
- 记录者：主Agent

### 2026-12-23｜进展｜完成T001-01仿真基准面板构建与双向固定效应基准回归
- 改了什么：依据派单`T001-01`编写Python面板构建脚本与Stata基准回归脚本，产出公司-年度主面板（P01，N=2,914，500家企业）及基准回归汇总表，在派单末尾追加回执并由主Agent验收更新T001局部稿。
- 关键进展：数字化转型程度（Dig）在无控制变量与含全部基准控制变量模型下均在1%水平上显著提升企业全要素生产率（TFP），方向与经济学预期一致。
- 涉及文件：BASELINE/scripts/01_build_baseline_panel.py、BASELINE/scripts/02_baseline_twfe.do、BASELINE/panels/panel_baseline.csv、BASELINE/tables/table1_baseline.md、TIMELINE/T001_数据构建与基准回归/任务派单/T001-01_仿真面板构建与基准回归.md、TIMELINE/T001_数据构建与基准回归/T001_局部稿.md
- 记录者：执行Agent / 主Agent

### 2026-12-22｜维护｜初始化仿真演示课题结构与原始数据
- 改了什么：参照通用模板初始化项目目录，生成两组仿真原始数据表（DS01财务与治理表、DS02年报数字化词频表，覆盖520家模拟上市公司2019—2024年共3,120条观测），新建`T001_数据构建与基准回归`主题目录。
- 关键进展：完成演示项目建档与仿真原始数据准备。
- 涉及文件：AGENTS.md、BASELINE/BASELINE_SPEC.md、TIMELINE/TIMELINE.md、公共文件/仿真原始数据/DS01_sim_firm_financial.csv、公共文件/仿真原始数据/DS02_sim_digital_text.csv、公共文件/研究备忘.md
- 记录者：研究者
