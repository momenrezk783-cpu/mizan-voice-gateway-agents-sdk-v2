import {chromium,expect} from '@playwright/test';
import {startPreview} from '../scripts/company-preview.mjs';
const preview=await startPreview();
let browser;
try{
 browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||undefined});
 const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true});
 await page.goto(preview.url);
 await page.getByLabel('المنشأة',{exact:true}).selectOption('demo-a');
 await page.getByLabel('الدور').selectOption('content');
 await page.getByLabel('المطلوب').fill('اكتب بوست عن خدمات المنشأة');
 await page.getByRole('button',{name:'إضافة لقائمة التنفيذ'}).click();
 await page.getByLabel('المطلوب').fill('مسودة تانية');
 await expect(page.getByText('مسودة تجريبية للمراجعة')).toBeVisible({timeout:12000});
 await expect(page.getByLabel('المطلوب')).toHaveValue('مسودة تانية');
 await page.getByText('ربط صفحة فيسبوك',{exact:true}).click();
 await page.getByLabel('رقم الصفحة').fill('12345');
 await page.getByLabel('Page Access Token').fill('preview-token-only');
 await page.getByRole('button',{name:'تحقّق واربط الصفحة'}).click();
 await expect(page.getByText('الصفحة المتصلة: صفحة اختبار')).toBeVisible();
 await page.getByRole('button',{name:'اعتماد النسخة'}).click();
 await page.getByRole('button',{name:'نشر على صفحة اختبار'}).click();
 await expect(page.getByRole('heading',{name:'المحتوى · تم النشر'})).toBeVisible();
 await page.getByLabel('المنشأة',{exact:true}).selectOption('demo-b');
 await expect(page.getByText('لسه مفيش مهام للمنشأة دي.')).toBeVisible();
 await expect(page.getByText('مفيش صفحة متصلة')).toBeVisible();
 if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth))throw Error('Mobile horizontal overflow');
 console.log('PASS mobile RTL company portal, approval, simulated Facebook publishing and tenant switch');
}finally{await browser?.close();await preview.close();}
